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
  resolveClientIp
} from "../../../../../lib/security/rate-limit";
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
 * ## Step-up when the person has a second factor (ADR-0058)
 *
 * The same rule as `POST /auth/password/change`: requiring `aal2` from someone
 * with no enrolled factor would refuse the feature to exactly the people who
 * cannot reach `aal2`. With a factor, a fresh step-up is required, so a stolen
 * aal1 session cannot use this to sign the owner out of everything.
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

type Prepared = { idempotencyKey: string };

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

export const POST = defineSelfServiceTenantRoute<Prepared>({
  allowedWhileTenantSuspended:
    "Revocation only ever removes access; refusing it would protect a stolen session.",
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
      `auth-sessions-end-everywhere:${clientIp}`,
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
  prepare: ({ request }) => {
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

    return { idempotencyKey };
  },
  handler: async ({ tx, tenantId, tokenHash, now, prepared, locals }) => {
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
