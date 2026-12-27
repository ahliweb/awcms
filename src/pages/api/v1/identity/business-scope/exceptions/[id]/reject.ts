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
import { rejectSoDConflictException } from "../../../../../../../modules/identity-access/application/sod-exception-service";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../../lib/security/request-body-limit";
import { malformedIdProblem } from "../../../../../../../modules/identity-access/domain/business-scope-id";

const IDEMPOTENCY_SCOPE = "identity_access_sod_conflict_exception_reject";

const REJECT_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_exceptions",
  action: "reject" as const
};

type DecideExceptionBody = {
  decisionReason?: unknown;
};

type RejectPrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  fieldProblem: string | null;
  decisionReason: string | null;
  requestHash: string;
};

/**
 * `POST /api/v1/identity/business-scope/exceptions/{id}/reject` (Issue #181) — reject a pending SoD conflict exception (the SAFE outcome — the conflict stays denied). Gated on `identity_access.business_scope_exceptions.reject`, `Idempotency-Key` required, audited `warning`.
 *
 * ADR-0193 step 4: default `write` class (the safe outcome; containment). The
 * route administers access, so it refuses every machine credential.
 */
export const POST = defineTenantRoute<RejectPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const exceptionId = params.id;
    if (!exceptionId) {
      return fail(400, "VALIDATION_ERROR", "Exception id is required.");
    }

    const idempotencyKey = request.headers.get("idempotency-key");

    const bodyRead = await readJsonBody<DecideExceptionBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = (bodyRead.value ?? {}) as DecideExceptionBody;
    const decisionReason = body.decisionReason ?? null;

    return {
      idempotencyKey,
      malformed: Boolean(bodyRead.malformed),
      fieldProblem:
        decisionReason === null || typeof decisionReason === "string"
          ? null
          : "decisionReason must be a string or null.",
      decisionReason: decisionReason as string | null,
      requestHash: computeRequestHash({
        ...body,
        id: exceptionId,
        action: "reject"
      })
    };
  },
  authorize: REJECT_GUARD,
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

    if (prepared.fieldProblem) {
      return fail(400, "VALIDATION_ERROR", prepared.fieldProblem);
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

    const result = await rejectSoDConflictException(
      tx,
      tenantId,
      auth.context.tenantUserId,
      exceptionId,
      prepared.decisionReason,
      correlationId
    );

    if (!result.ok) {
      if (result.reason === "not_found") {
        return fail(404, "NOT_FOUND", "SoD conflict exception not found.");
      }
      return fail(
        409,
        "INVALID_STATE",
        "SoD conflict exception is not pending."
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
