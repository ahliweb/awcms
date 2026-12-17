import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { releaseLegalHold } from "../../../../../../modules/data-lifecycle/application/legal-hold-service";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";

const IDEMPOTENCY_SCOPE = "data_lifecycle_legal_hold_release";

type ReleaseLegalHoldBody = {
  releaseReason?: unknown;
};

type ReleasePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  body: ReleaseLegalHoldBody;
};

/**
 * `POST /api/v1/data-lifecycle/legal-holds/{id}/release` (ADR-0037) — end an
 * active legal hold. Deliberately a DISTINCT permission
 * (`data_lifecycle.legal_hold.release`) from `.create` — "default-deny release":
 * holding `create` does not imply the ability to `release`. High-risk mutation:
 * requires `Idempotency-Key`, reason-required, audited `critical`.
 *
 * ADR-0193 step 4: a `sensitive_write` (it lifts a retention freeze). The
 * `release` action is outside the ADR-0092 write ceiling, so a machine
 * credential is refused as before.
 */
export const POST = defineTenantRoute<ReleasePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<ReleaseLegalHoldBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      idempotencyKey: request.headers.get("idempotency-key"),
      malformed: Boolean(bodyRead.malformed),
      body: (bodyRead.value ?? {}) as ReleaseLegalHoldBody
    };
  },
  authorize: {
    moduleKey: "data_lifecycle",
    activityCode: "legal_hold",
    action: "release"
  },
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const holdId = params.id;
    const { idempotencyKey, malformed, body } = prepared;
    const correlationId = locals.correlationId;

    if (!holdId) {
      return fail(400, "VALIDATION_ERROR", "Legal hold id is required.");
    }

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const releaseReason =
      typeof body.releaseReason === "string" ? body.releaseReason : "";
    const requestHash = computeRequestHash({
      ...body,
      id: holdId,
      action: "release"
    });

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

    const result = await releaseLegalHold(
      tx,
      tenantId,
      auth.context.tenantUserId,
      holdId,
      { releaseReason },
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
        return fail(404, "NOT_FOUND", "Legal hold not found.");
      }
      return fail(409, "ALREADY_RELEASED", "Legal hold is already released.");
    }

    const successResponse = ok({ legalHold: result.hold });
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
