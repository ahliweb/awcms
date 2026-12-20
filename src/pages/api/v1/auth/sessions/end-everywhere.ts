import {
  fail,
  jsonResponse
} from "../../../../../modules/_shared/api-response";
import { defineSelfServiceTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { isMachineCredentialToken } from "../../../../../lib/auth/machine-credential-token";
import {
  checkSharedRateLimit,
  resolveClientIp,
  rateLimitKeyForIp
} from "../../../../../lib/security/rate-limit";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  currentPasswordWork,
  verifyCurrentPassword,
  type CurrentPasswordProof
} from "../../../../../modules/identity-access/application/current-password";
import { getMfaStatus } from "../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../modules/identity-access/application/mfa-session-assurance";
import {
  endOwnSessionsEverywhere,
  resolveEverywhereCaller
} from "../../../../../modules/identity-access/application/end-sessions-everywhere";

/**
 * `POST /api/v1/auth/sessions/end-everywhere` — end every session of mine in
 * every tenant I belong to, except this one (#1644, S6 of #1531).
 *
 * ## Self-service, like the three session routes beside it
 *
 * The subject is the session bearer and the route accepts no parameter that
 * could name anybody else: no body, no query. The other tenants are reached by
 * the credential epoch and by the sql/485 function bound to this token hash.
 *
 * ## Step-up with a second factor, the current password without one
 *
 * The same rule as `POST /auth/password/change`: requiring `aal2` from someone
 * with no enrolled factor would refuse the feature to exactly the people who
 * cannot reach `aal2`. With a factor, a fresh step-up is required; without
 * one, `currentPassword` in the body is verified (`verifyCurrentPassword`, the
 * #1004 enrolment re-authentication pattern). Either way a stolen session
 * alone cannot sign its owner out of everything.
 *
 * ## Idempotency-Key required
 *
 * Mutating, cross-tenant, and audited per tenant: a retried request must
 * replay the first answer rather than write a second set of audit rows. The
 * key is scoped to the caller's tenant user. Refusals (401, 403) are decided
 * before the key is consulted, so a replay cannot tell a stranger anything the
 * refusal did not.
 *
 * ## The answer is one count
 *
 * How many sessions ended, across all tenants. No tenant id, name or count of
 * memberships is returned.
 */
const NO_STORE_HEADERS = { "cache-control": "private, no-store" };

const RATE_LIMIT = { maxAttempts: 5, windowMs: 60_000 };

const IDEMPOTENCY_SCOPE = "auth_sessions_end_everywhere";

type Prepared = { idempotencyKey: string; currentPassword: string | null };

function authRequired(): Response {
  return fail(
    401,
    "AUTH_REQUIRED",
    "Authentication required.",
    {},
    undefined,
    NO_STORE_HEADERS
  );
}

export const POST = defineSelfServiceTenantRoute<
  Prepared,
  CurrentPasswordProof
>({
  allowedWhileTenantSuspended:
    "Revocation only ever removes access; refusing it would protect a stolen session.",
  // ADR-0193: opt-out recorded by the owner decision of 2026-12-17.
  rateLimit: {
    optOut:
      "Security-restoring action that must work during an incident: the principal key is the identity, shared by the victim and an attacker holding a stolen session, so a per-identity write budget would let the attacker lock the victim out of ending the attacker's session; the route stays behind session authentication."
  },
  workClass: "interactive",
  onUnauthenticated: (reason) =>
    reason === "tenant"
      ? fail(
          400,
          "TENANT_REQUIRED",
          "Tenant header `x-awcms-tenant-id` is required.",
          {},
          undefined,
          NO_STORE_HEADERS
        )
      : authRequired(),
  beforeTransaction: async ({ request, token, clientAddress }) => {
    // A machine credential has no sessions of its own to end.
    if (isMachineCredentialToken(token)) return authRequired();

    const clientIp = resolveClientIp(request, clientAddress);
    const rateLimit = await checkSharedRateLimit(
      `auth-sessions-end-everywhere:${rateLimitKeyForIp(clientIp)}`,
      RATE_LIMIT
    );

    if (rateLimit.allowed) return undefined;

    return fail(
      429,
      "RATE_LIMITED",
      "Too many revocation requests from this source. Try again later.",
      {},
      undefined,
      {
        ...NO_STORE_HEADERS,
        "retry-after": String(rateLimit.retryAfterSec)
      }
    );
  },
  prepare: async ({ request }) => {
    const idempotencyKey = request.headers.get("idempotency-key")?.trim();

    if (!idempotencyKey || idempotencyKey.length > 200) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required.",
        {},
        undefined,
        NO_STORE_HEADERS
      );
    }

    // Optional body: `{ "currentPassword": "…" }`, required only from a person
    // with no second factor (security audit follow-up of #1644).
    const bodyRead = await readJsonBody<{ currentPassword?: unknown }>(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    if (bodyRead.malformed) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "The request body must be JSON.",
        {},
        undefined,
        NO_STORE_HEADERS
      );
    }

    const raw = bodyRead.value?.currentPassword;

    return {
      idempotencyKey,
      currentPassword: typeof raw === "string" && raw.length > 0 ? raw : null
    };
  },
  handler: async ({
    tx,
    tenantId,
    tokenHash,
    now,
    prepared,
    locals,
    proof
  }) => {
    const caller = await resolveEverywhereCaller(tx, tenantId, tokenHash, now);

    if (!caller) return authRequired();

    const mfa = await getMfaStatus(tx, tenantId, caller.identityId);

    if (mfa.enabled) {
      const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

      if (!stepUp.ok) {
        return fail(
          403,
          "STEP_UP_REQUIRED",
          "This action requires recent multi-factor verification. Complete a step-up and retry.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }
    } else {
      // No second factor: the current password is the re-authentication, as
      // for MFA enrolment from a session (#1004). Without it a stolen aal1
      // session could sign its owner out of every tenant.
      if (!prepared.currentPassword) {
        return fail(
          400,
          "PASSWORD_REQUIRED",
          "currentPassword is required to end every session from a signed-in session.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }

      // Issue #1962: the verify is argon2id and runs between two transactions.
      // Pass 1 resolves what to verify against and returns it as outside work;
      // pass 2 (here again, with the proof) settles it under the principal lock.
      const verified = await verifyCurrentPassword(
        tx,
        {
          tenantId,
          identityId: caller.identityId,
          now,
          // #1641: a wrong current password here spends this session's
          // re-authentication budget, as password change and MFA enrolment do.
          budget: { tokenHash }
        },
        proof
      );

      if (verified.outcome === "verify_required") {
        return currentPasswordWork(
          prepared.currentPassword,
          verified.credentialHash
        );
      }

      // The session spent that budget and was revoked: this caller is no
      // longer signed in (the same answer as password change, #1641).
      if (verified.outcome === "session_ended") {
        return authRequired();
      }

      if (verified.outcome === "invalid") {
        return fail(
          400,
          "INVALID_CREDENTIALS",
          "The current password is incorrect.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }

      if (verified.outcome === "locked") {
        return fail(
          429,
          "RATE_LIMITED",
          "Too many failed attempts. Try again later.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }

      if (verified.outcome === "no_credential") {
        return fail(
          403,
          "REAUTHENTICATION_REQUIRED",
          "Re-authentication is not possible from this session. Sign in again.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }
    }

    const actor = userIdempotencyActor(caller.tenantUserId);
    const requestHash = computeRequestHash({ action: "end_everywhere" });
    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      actor
    );

    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request.",
          {},
          undefined,
          NO_STORE_HEADERS
        );
      }

      return jsonResponse(existing.responseBody, {
        status: existing.responseStatus,
        headers: NO_STORE_HEADERS
      });
    }

    const result = await endOwnSessionsEverywhere(tx, {
      tenantId,
      tokenHash,
      caller,
      now,
      correlationId: locals.correlationId
    });

    const body = {
      success: true,
      data: { revokedCount: result.revokedCount },
      meta: {}
    };

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      actor,
      requestHash,
      200,
      body
    );

    return jsonResponse(body, { status: 200, headers: NO_STORE_HEADERS });
  }
});
