import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  created,
  fail,
  jsonResponse
} from "../../../../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../../modules/_shared/idempotency";
import { checkSharedRateLimit } from "../../../../../../../lib/security/rate-limit";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../../lib/security/request-body-limit";
import { OMES_GUARDS } from "../../../../../../../modules/omes-control/domain/permissions";
import { DEFAULT_ENROLLMENT_SIGNATURE_SCHEME } from "../../../../../../../modules/omes-control/domain/worker-identity";
import { validateEnrollmentChallengeRequest } from "../../../../../../../modules/omes-control/domain/server-registration";
import { issueEnrollmentChallengeForServer } from "../../../../../../../modules/omes-control/application/enrollment-management";
import { recordAuditEvent } from "../../../../../../../modules/logging/application/audit-log";

const IDEMPOTENCY_SCOPE = "omes_enrollment_challenge_issue";
const ISSUE_RATE_LIMIT = { maxAttempts: 20, windowMs: 60_000 };

type Prepared =
  | { valid: true; idempotencyKey: string; body: unknown }
  | { valid: false; response: Response };

/**
 * `POST /api/v1/omes/servers/{id}/enrollment-challenges` (Issue
 * ahliweb/omes#198) — mints a one-time enrollment challenge for a server
 * registered but not yet enrolled. Guarded by
 * `omes_control.enrollments.manage`. The raw challenge is returned in THIS
 * response only — never again (sql/158).
 *
 * The OPTIONAL JSON body `{ "signatureScheme": ... }` lets the authorised
 * operator choose the request-signature scheme the redeeming worker is pinned
 * to (ADR-0177 option C, #1664). No body means `omes-worker-sig-v2`. The
 * choice is validated against the closed list, folded into the idempotency
 * request hash (so replaying a key with a different scheme is a conflict, not
 * a replay), recorded on the audit event, and never comes from the worker.
 */
export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request }): Promise<Prepared> => {
    const idempotencyKey = request.headers.get("idempotency-key");

    if (!idempotencyKey) {
      return {
        valid: false,
        response: fail(
          400,
          "IDEMPOTENCY_REQUIRED",
          "Idempotency-Key header is required."
        )
      };
    }

    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return {
        valid: false,
        response: bodyTooLargeResponse(bodyRead.limitBytes)
      };
    }

    if (bodyRead.malformed) {
      return {
        valid: false,
        response: fail(
          400,
          "VALIDATION_ERROR",
          "Request body must be valid JSON."
        )
      };
    }

    return { valid: true, idempotencyKey, body: bodyRead.value };
  },
  authorize: OMES_GUARDS.enrollments.manage,
  handler: async ({ tx, tenantId, now, auth, prepared, params, locals }) => {
    if (!prepared.valid) {
      return prepared.response;
    }

    const serverId = params.id;

    if (!serverId) {
      return fail(400, "VALIDATION_ERROR", "Server id is required.");
    }

    const validation = validateEnrollmentChallengeRequest(prepared.body);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Enrollment challenge input is invalid.",
        {},
        validation.errors
      );
    }

    const requestHash = computeRequestHash({
      action: "issue_enrollment_challenge",
      serverId,
      signatureScheme: validation.signatureScheme
    });
    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "omes_control",
        action: "omes_control.enrollments.manage",
        resourceType: "omes_enrollment",
        severity: "warning",
        message: `Enrollment-challenge issuance request replayed for server ${serverId} (Idempotency-Key reuse, same payload).`,
        attributes: {
          serverId,
          signatureScheme: validation.signatureScheme,
          idempotencyReplay: true
        },
        correlationId: locals.correlationId
      });

      // Deliberately NOT the original 201 response — see below: what is
      // stored for THIS scope is a redacted stand-in, never the raw
      // challenge, so a replay cannot resurrect a secret that was shown to
      // the caller exactly once on the original request.
      return jsonResponse(existing.responseBody, {
        status: existing.responseStatus
      });
    }

    const rateLimit = await checkSharedRateLimit(
      `omes-enrollment-challenge:${auth.context.tenantUserId}`,
      ISSUE_RATE_LIMIT,
      now.getTime()
    );

    if (!rateLimit.allowed) {
      return fail(
        429,
        "RATE_LIMITED",
        "Too many enrollment-challenge requests. Try again shortly.",
        {},
        undefined,
        { "retry-after": String(rateLimit.retryAfterSec) }
      );
    }

    const outcome = await issueEnrollmentChallengeForServer(
      tx,
      tenantId,
      serverId,
      now,
      validation.signatureScheme
    );

    if (outcome.outcome === "server_not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Server not found.");
    }

    if (outcome.outcome === "server_not_eligible") {
      return fail(
        409,
        "SERVER_NOT_ELIGIBLE",
        // ONE body for every reason (decommissioned, live status, an already
        // enrolled worker): the state is not echoed, so the refusal is no
        // oracle for which of them applies.
        "Server cannot be issued a new enrollment challenge in its current state."
      );
    }

    // A scheme other than the default is a WEAKER choice (ADR-0177: legacy
    // and v1 are accepted only until the sunset). It is audited at `critical`
    // so alerting can key on severity instead of parsing attributes (#1771
    // L-1); the default stays `warning`. Same action and resource type: this
    // is the same act, only louder.
    const nonDefaultScheme =
      outcome.signatureScheme !== DEFAULT_ENROLLMENT_SIGNATURE_SCHEME;

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "omes_control",
      action: "omes_control.enrollments.manage",
      resourceType: "omes_enrollment",
      resourceId: outcome.workerId,
      severity: nonDefaultScheme ? "critical" : "warning",
      message: `Enrollment challenge issued for server ${serverId} (signature scheme ${outcome.signatureScheme}, ${validation.explicit ? "chosen by the operator" : "default"}${nonDefaultScheme ? ", NON-DEFAULT scheme" : ""}).`,
      attributes: {
        serverId,
        workerId: outcome.workerId,
        expiresAt: outcome.expiresAt,
        signatureScheme: outcome.signatureScheme,
        signatureSchemeSource: validation.explicit ? "operator" : "default",
        nonDefaultScheme
      },
      correlationId: locals.correlationId
    });

    // The LIVE response carries the raw challenge — this is the one and
    // only time it is ever shown. What gets PERSISTED to the idempotency
    // store (`awcms_idempotency_keys`, an ordinary table with no
    // secret-shaped-value scrubbing of its own) is a deliberately
    // DIFFERENT, redacted body: sql/158's whole discipline is "the raw
    // challenge is never persisted, only its hash" and a naive
    // save-then-replay of the same body as this response would silently
    // break that the moment a second request used this Idempotency-Key.
    const response = created({
      workerId: outcome.workerId,
      enrollmentChallenge: outcome.rawChallenge,
      expiresAt: outcome.expiresAt,
      signatureScheme: outcome.signatureScheme
    });

    const redactedReplayBody = await created({
      workerId: outcome.workerId,
      enrollmentChallenge: "[REDACTED_ALREADY_SHOWN_ONCE]",
      expiresAt: outcome.expiresAt,
      signatureScheme: outcome.signatureScheme
    })
      .clone()
      .json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      201,
      redactedReplayBody
    );

    return response;
  }
});
