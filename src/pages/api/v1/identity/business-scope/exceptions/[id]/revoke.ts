import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../../modules/_shared/idempotency";
import { revokeSoDConflictException } from "../../../../../../../modules/identity-access/application/sod-exception-service";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../../lib/security/request-body-limit";
import { malformedIdProblem } from "../../../../../../../modules/identity-access/domain/business-scope-id";

const IDEMPOTENCY_SCOPE = "identity_access_sod_conflict_exception_revoke";

const REVOKE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_exceptions",
  action: "revoke" as const
};

type RevokeExceptionBody = {
  revokeReason?: unknown;
};

type RevokePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  revokeReason: string;
  requestHash: string;
};

/**
 * `POST /api/v1/identity/business-scope/exceptions/{id}/revoke` (Issue #181) — revoke a previously approved SoD conflict exception, ending the override early (immediately ineffective at the next decision). Gated on `identity_access.business_scope_exceptions.revoke`, `Idempotency-Key` required, reason-required, audited `critical`.
 *
 * ADR-0193 step 4: default `write` class (revocation is containment, per the
 * 2026-12-17 owner decision). The route administers access, so it refuses every
 * machine credential.
 */
export const POST = defineTenantRoute<RevokePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const exceptionId = params.id;
    if (!exceptionId) {
      return fail(400, "VALIDATION_ERROR", "Exception id is required.");
    }

    const idempotencyKey = request.headers.get("idempotency-key");

    const bodyRead = await readJsonBody<RevokeExceptionBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = (bodyRead.value ?? {}) as RevokeExceptionBody;

    return {
      idempotencyKey,
      malformed: Boolean(bodyRead.malformed),
      revokeReason:
        typeof body.revokeReason === "string" ? body.revokeReason : "",
      requestHash: computeRequestHash({
        ...body,
        id: exceptionId,
        action: "revoke"
      })
    };
  },
  authorize: REVOKE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const exceptionId = params.id as string;
    const correlationId = locals.correlationId;
    const { idempotencyKey, requestHash } = prepared;

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (prepared.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const idProblem = malformedIdProblem({ id: exceptionId });

    if (idProblem) {
      return fail(400, "VALIDATION_ERROR", idProblem);
    }

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    const result = await revokeSoDConflictException(
      tx,
      tenantId,
      auth.context.tenantUserId,
      exceptionId,
      { revokeReason: prepared.revokeReason },
      correlationId
    );

    if (!result.ok) {
      if (result.reason === "validation") {
        return fail(
          400,
          "VALIDATION_ERROR",
          result.errors
            .map((error) => `${error.field}: ${error.message}`)
            .join("; ")
        );
      }
      if (result.reason === "not_found") {
        return fail(404, "NOT_FOUND", "SoD conflict exception not found.");
      }
      return fail(
        409,
        "INVALID_STATE",
        "SoD conflict exception is not approved."
      );
    }

    const successResponse = ok({ exception: result.exception });
    const successBody = await successResponse.clone().json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );

    return successResponse;
  }
});
