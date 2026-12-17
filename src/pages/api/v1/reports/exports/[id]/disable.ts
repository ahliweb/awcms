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
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { disableScheduledExport } from "../../../../../../modules/reporting/application/scheduled-export-store";
import {
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH
} from "../../../../../../modules/reporting/domain/operator-input-bounds";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";

const IDEMPOTENCY_SCOPE = "reporting_scheduled_export_disable";

type DisableBody = { reason?: unknown };

type DisablePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  body: DisableBody;
};

/**
 * `POST /api/v1/reports/exports/{id}/disable` (Issue #753) — disable
 * (soft-delete) a scheduled export config. High-risk (`configure`),
 * reason-required, `Idempotency-Key`-required, audited. On
 * `defineTenantRoute` since ADR-0193 step 4 (default write rate limit).
 */
export const POST = defineTenantRoute<DisablePrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<DisableBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      idempotencyKey: request.headers.get("idempotency-key"),
      malformed: Boolean(bodyRead.malformed),
      body: (bodyRead.value ?? {}) as DisableBody
    };
  },
  authorize: {
    moduleKey: "reporting",
    activityCode: "exports",
    action: "configure"
  },
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const { idempotencyKey, body } = prepared;
    const id = params.id;
    const correlationId = locals.correlationId;

    if (!id) {
      return fail(400, "VALIDATION_ERROR", "Scheduled export id is required.");
    }

    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const requestHash = computeRequestHash({ ...body, id, action: "disable" });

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

    if (
      reason.length < MIN_REASON_LENGTH ||
      reason.length > MAX_REASON_LENGTH
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason must be ${MIN_REASON_LENGTH}-${MAX_REASON_LENGTH} characters.`
      );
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

    const disabled = await disableScheduledExport(
      tx,
      tenantId,
      id,
      auth.context.tenantUserId,
      reason
    );

    if (!disabled) {
      return fail(
        404,
        "NOT_FOUND",
        "Scheduled export not found (or already disabled)."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "reporting",
      action: "reporting.export.schedule_disabled",
      resourceType: "reporting_scheduled_export",
      resourceId: id,
      severity: "info",
      message: `Scheduled export "${id}" disabled.`,
      attributes: { reason },
      correlationId
    });

    const successResponse = ok({ id, disabled: true });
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
