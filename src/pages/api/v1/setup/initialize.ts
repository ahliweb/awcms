import type { APIRoute } from "astro";

import { fail, ok } from "../../../../modules/_shared/api-response";
import { log } from "../../../../lib/logging/logger";
import { getSetupDatabaseClient } from "../../../../lib/database/client";
import {
  checkSharedRateLimit,
  resolveClientIp,
  rateLimitKeyForIp
} from "../../../../lib/security/rate-limit";
import { parsePositiveIntSetting } from "../../../../lib/security/env-thresholds";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  enforcePublicFormCaptcha,
  PUBLIC_FORM_NAMES
} from "../../../../lib/security/public-form-challenge";
import { hashPassword } from "../../../../lib/auth/password";
import { PasswordHashBusyError } from "../../../../lib/auth/password-hash-gate";
import {
  checkSetupBootstrapToken,
  SETUP_BOOTSTRAP_TOKEN_HEADER
} from "../../../../modules/tenant-admin/domain/setup-bootstrap-token";
import { validateSetupInitializeInput } from "../../../../modules/tenant-admin/domain/setup-validation";
import { bootstrapPlatformTenant } from "../../../../modules/tenant-admin/application/platform-bootstrap";

/**
 * Source-scoped volumetric rate limit for the public, unauthenticated setup
 * endpoint (Issue #186, F5 — symmetric with `auth/login.ts`). There is no
 * tenant yet (this endpoint CREATES the first one), so the bucket is keyed by
 * source alone. A loose ceiling: setup is a once-only bootstrap, so a
 * legitimate operator never approaches it, but it bounds how many outbound
 * Cloudflare siteverify round-trips (and multi-row bootstrap attempts) an
 * unauthenticated caller can drive on a full-online deployment.
 */
// The highest-value of the three: this endpoint bootstraps a tenant, office and
// owner for an UNAUTHENTICATED caller, and the rate limit is the only thing
// bounding how many Cloudflare siteverify round-trips and multi-row bootstrap
// attempts one caller can drive. A `NaN` ceiling removes that bound entirely.
const SETUP_RATE_LIMIT_MAX = parsePositiveIntSetting(
  process.env.SETUP_RATE_LIMIT_MAX,
  10,
  "SETUP_RATE_LIMIT_MAX"
);
const SETUP_RATE_LIMIT_WINDOW_SEC = parsePositiveIntSetting(
  process.env.SETUP_RATE_LIMIT_WINDOW_SEC,
  60,
  "SETUP_RATE_LIMIT_WINDOW_SEC"
);

/**
 * Uses `getSetupDatabaseClient()` — a dedicated setup role, not the
 * ordinary web-runtime connection every other route uses. The only route
 * that creates a tenant/office/owner from scratch.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  // Rate limit FIRST (cheapest rejection, before token / body read / Turnstile /
  // bootstrap) — mirrors login.ts. Keyed by source so a caller can't drive
  // unbounded siteverify round-trips or bootstrap attempts.
  const clientIp = resolveClientIp(request, clientAddress);
  const rateLimit = await checkSharedRateLimit(
    `setup:${rateLimitKeyForIp(clientIp)}`,
    {
      maxAttempts:
        Number.isFinite(SETUP_RATE_LIMIT_MAX) && SETUP_RATE_LIMIT_MAX > 0
          ? SETUP_RATE_LIMIT_MAX
          : 10,
      windowMs:
        (Number.isFinite(SETUP_RATE_LIMIT_WINDOW_SEC) &&
        SETUP_RATE_LIMIT_WINDOW_SEC > 0
          ? SETUP_RATE_LIMIT_WINDOW_SEC
          : 60) * 1000
    }
  );

  if (!rateLimit.allowed) {
    return fail(
      429,
      "RATE_LIMITED",
      "Too many setup attempts from this source. Try again later.",
      {},
      undefined,
      { "retry-after": String(rateLimit.retryAfterSec) }
    );
  }

  // Second, before the body, the captcha, the password hash and any query: only
  // the operator who set `SETUP_BOOTSTRAP_TOKEN` may run setup. One answer for
  // every refusal; the log line tells the operator which one it was.
  const tokenCheck = checkSetupBootstrapToken(
    request.headers.get(SETUP_BOOTSTRAP_TOKEN_HEADER)
  );

  if (!tokenCheck.allowed) {
    // `not_configured` is the normal state once setup has run.
    const level = tokenCheck.reason === "mismatch" ? "warning" : "info";

    log(level, "setup.bootstrap_token.refused", {
      moduleKey: "tenant_admin",
      reason: tokenCheck.reason
    });

    return fail(
      403,
      "SETUP_TOKEN_REQUIRED",
      "Setup needs the X-Setup-Bootstrap-Token header with the value of SETUP_BOOTSTRAP_TOKEN on the server. The server log names the reason of a refusal."
    );
  }

  const bodyRead = await readJsonBody(request);
  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

  const validation = validateSetupInitializeInput(bodyRead.value);

  if (!validation.valid) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "Setup input is invalid.",
      {},
      validation.errors
    );
  }

  // Issue #186 — Cloudflare Turnstile bot challenge, BEFORE the multi-row
  // tenant/owner bootstrap below and outside its transaction. A no-op on every
  // local/offline/LAN deployment. Setup is a once-only, singleton-locked
  // endpoint, but still worth gating on a full-online profile: an attacker
  // racing this public, unauthenticated, high-value bootstrap before a real
  // operator completes it is exactly what Turnstile exists for. Bound to a
  // distinct `setup` action so a token minted for the login form cannot be
  // replayed here.
  const challengeRefusal = await enforcePublicFormCaptcha(
    request,
    PUBLIC_FORM_NAMES.setup,
    bodyRead.value,
    { clientIp, tenantId: null }
  );

  if (challengeRefusal) {
    return challengeRefusal;
  }

  const input = validation.value;
  const sql = getSetupDatabaseClient();

  // Issue #1962 — the owner's password is hashed BEFORE the bootstrap
  // transaction (which takes the setup singleton's row and creates a tenant),
  // not inside it. Once setup is done the answer is the same 403 the bootstrap
  // gives, decided before any hash, so a finished installation cannot be made
  // to spend argon2id by anyone who finds this public endpoint. Two concurrent
  // first setups both pass this read and both hash; the singleton claim inside
  // the transaction still lets exactly one win.
  const alreadyInitialized = (await sql`
    SELECT 1 AS initialized FROM awcms_setup_state LIMIT 1
  `) as unknown[];

  if (alreadyInitialized.length > 0) {
    return fail(403, "ACCESS_DENIED", "Setup has already been completed.");
  }

  let ownerPasswordHash: string;

  try {
    ownerPasswordHash = await hashPassword(input.ownerPassword, {
      signal: request.signal
    });
  } catch (error) {
    if (error instanceof PasswordHashBusyError) return error.response;
    throw error;
  }

  return sql.begin(async (tx) => {
    const result = await bootstrapPlatformTenant(tx, input, ownerPasswordHash);

    if (result.outcome === "already_initialized") {
      return fail(403, "ACCESS_DENIED", "Setup has already been completed.");
    }

    return ok({
      tenantId: result.tenantId,
      officeId: result.officeId,
      ownerProfileId: result.ownerProfileId,
      ownerIdentityId: result.ownerIdentityId,
      ownerTenantUserId: result.ownerTenantUserId,
      ownerRoleId: result.ownerRoleId
    });
  });
};
