import type { APIRoute } from "astro";
import { normalizeTenantId } from "../../../../../lib/database/tenant-context";

import { getDatabaseClient } from "../../../../../lib/database/client";
import {
  hashClientIp,
  summarizeUserAgent
} from "../../../../../lib/security/client-fingerprint";
import { resolveClientIp } from "../../../../../lib/security/rate-limit";
import { checkAuthRateLimit } from "../../../../../lib/security/auth-rate-limit";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  enforcePublicFormCaptcha,
  PUBLIC_FORM_NAMES
} from "../../../../../lib/security/public-form-challenge";
import { passwordFieldError } from "../../../../../lib/auth/password-policy";
import {
  hashNewPassword,
  type HashedPassword
} from "../../../../../lib/auth/password";
import { PasswordHashBusyError } from "../../../../../lib/auth/password-hash-gate";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import {
  completePasswordReset,
  preparePasswordReset,
  type CompletePasswordResetResult
} from "../../../../../modules/identity-access/application/password-reset";
import { withPublicAuthTenant } from "../../../../../modules/identity-access/application/public-auth-tenant";
import { validateCompleteResetInput } from "../../../../../modules/identity-access/domain/password-reset-validation";
import { recordPublicAuthAuditEvent } from "../../../../../modules/identity-access/application/public-auth-audit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";

const RATE_LIMIT_MAX_ATTEMPTS = Number(
  process.env.AUTH_PASSWORD_RESET_RATE_LIMIT_MAX ?? 5
);
const RATE_LIMIT_WINDOW_SEC = Number(
  process.env.AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC ?? 900
);

const GENERIC_INVALID_TOKEN_MESSAGE =
  "This password reset link is invalid or has expired.";

/**
 * `POST /api/v1/auth/password/reset` (Wave 2 delta auth, adapted from
 * awcms-micro Issue #496).
 *
 * The mirror image of `forgot.ts`: that endpoint refuses to distinguish its
 * successes, this one refuses to distinguish its failures. Not-found, expired,
 * already-used, deactivated-since-issue and SSO-only all return the same
 * `PASSWORD_RESET_INVALID`, so the endpoint cannot be used to fingerprint the
 * state of a token someone is holding. The audit event records the specific
 * reason.
 *
 * On success the password is replaced, the lockout counters are cleared, the
 * token is burned, and EVERY session of that identity is revoked — see
 * `application/session-revocation.ts` for why that last one is not optional.
 *
 * Not routed through `defineTenantRoute`: there is no session to authorize.
 */
export const POST: APIRoute = async ({ request, clientAddress, locals }) => {
  const tenantId = normalizeTenantId(request.headers.get("x-awcms-tenant-id"));

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  // Rate limit before touching the database: this endpoint lets a caller guess
  // at a token, so it is bounded like login's credential-guessing surface.
  const clientIp = resolveClientIp(request, clientAddress);
  const rateLimit = await checkAuthRateLimit({
    clientIp,
    tenantId,
    scope: "password-reset",
    config: {
      maxAttempts: RATE_LIMIT_MAX_ATTEMPTS,
      windowMs: RATE_LIMIT_WINDOW_SEC * 1000
    }
  });

  if (!rateLimit.allowed) {
    return fail(
      429,
      "RATE_LIMITED",
      "Too many password reset attempts from this source. Try again later.",
      {},
      undefined,
      { "retry-after": String(rateLimit.retryAfterSec) }
    );
  }

  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  const rawBody = bodyRead.value;
  const validation = validateCompleteResetInput(rawBody);

  if (!validation.valid) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "token and newPassword are required.",
      {},
      validation.errors
    );
  }

  // Full-online only (Issue #186): a no-op on every local/offline/LAN
  // deployment, and cheaper than the argon2id hash + DB mutation below when it
  // does apply.
  const challengeRefusal = await enforcePublicFormCaptcha(
    request,
    PUBLIC_FORM_NAMES.passwordReset,
    rawBody,
    { clientIp }
  );

  if (challengeRefusal) {
    return challengeRefusal;
  }

  const sql = getDatabaseClient();
  const now = new Date();
  const correlationId = locals.correlationId;
  const source = {
    ipHash: hashClientIp(clientIp),
    userAgent: summarizeUserAgent(request)
  };

  const token = validation.value.token;
  const newPassword = validation.value.newPassword;

  /**
   * The answer to every refusal, from whichever phase found it. An `invalid`
   * link is audited inside the transaction that found it, which then COMMITS
   * — deliberately: the audit row is the record of a failed redemption
   * attempt and must survive; nothing else was mutated on that path.
   */
  const refuse = async (
    tx: Bun.SQL,
    result: Exclude<CompletePasswordResetResult, { outcome: "success" }>
  ): Promise<Response> => {
    if (result.outcome === "password_rejected") {
      // Nothing was written and the link is still live. The refusal is the
      // same 400 VALIDATION_ERROR every other path answers a refused
      // password with; the audit trail records nothing, as it does not for
      // any other validation failure.
      return fail(
        400,
        "VALIDATION_ERROR",
        "newPassword does not meet the password policy.",
        {},
        [passwordFieldError("newPassword", result.violation, result.minLength)]
      );
    }

    await recordPublicAuthAuditEvent(tx, {
      tenantId,
      moduleKey: "identity_access",
      action: "password_reset_failed",
      resourceType: "identity",
      severity: "warning",
      message: `Password reset attempt failed: ${result.reason}.`,
      attributes: { reason: result.reason, ...source },
      correlationId
    });

    return fail(400, "PASSWORD_RESET_INVALID", GENERIC_INVALID_TOKEN_MESSAGE);
  };

  // Issue #1962 — three phases, so argon2id never runs while the token row is
  // locked or a pool connection is held. Phase 1 answers every refusal
  // without a lock and without the hash (a dead link or a refused password
  // still costs no argon2id work); phase 2 hashes with no transaction open,
  // under the `auth_hash` gate; phase 3 locks the token row, re-checks every
  // precondition against the state it finds then, and writes.
  const prepared = await withPublicAuthTenant(
    sql,
    tenantId,
    { workClass: "interactive" },
    async (tx) => {
      const checked = await preparePasswordReset(
        tx,
        tenantId,
        token,
        newPassword,
        now
      );

      return checked.outcome === "ready" ? null : refuse(tx, checked);
    }
  );

  if (prepared instanceof Response) return prepared;

  let hashed: HashedPassword;

  try {
    hashed = await hashNewPassword(newPassword, { signal: request.signal });
  } catch (error) {
    if (error instanceof PasswordHashBusyError) return error.response;
    throw error;
  }

  return withPublicAuthTenant(
    sql,
    tenantId,
    { workClass: "interactive" },
    async (tx) => {
      // A fresh clock: the expiry is judged at the moment the link is spent,
      // not before the hash and the queue wait.
      const result = await completePasswordReset(
        tx,
        tenantId,
        token,
        hashed,
        new Date()
      );

      if (result.outcome !== "success") return refuse(tx, result);

      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: "identity_access",
        action: "password_reset_completed",
        resourceType: "identity",
        resourceId: result.identityId,
        severity: "warning",
        message: "Password reset completed; all sessions revoked.",
        attributes: source,
        correlationId
      });

      return ok({ reset: true });
    }
  );
};
