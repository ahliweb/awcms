import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { recordCounter } from "../../../../../../lib/observability/metrics-port";
import {
  cancelWorkflowInstance,
  WorkflowRecoveryError
} from "../../../../../../modules/workflow-approval/application/workflow-recovery";
import { MAX_REASON_LENGTH } from "../../../../../../modules/workflow-approval/domain/reason-bounds";

const CANCEL_GUARD = {
  moduleKey: "workflow",
  activityCode: "recovery",
  action: "cancel" as const
};
const IDEMPOTENCY_SCOPE = "workflow_instance_cancel";

type CancelRequestBody = { reason?: unknown };

type CancelPrepared = { instanceId: string; reason: string };

/**
 * `POST /api/v1/workflows/instances/{id}/cancel` (Issue #747) —
 * administrative recovery: cancels a `pending` instance and every one of
 * its `pending` tasks. Explicit permission (`workflow.recovery.cancel`),
 * reason required, `Idempotency-Key` (high-risk), fully audited. Never
 * deletes the instance/task rows — appends a status transition
 * (`cancelled`) with `cancelled_at`/`cancelled_by`/`cancel_reason`.
 */
export const POST = defineTenantRoute<CancelPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CANCEL_GUARD,
  prepare: async ({ request, params }) => {
    const instanceId = params.id;
    if (!instanceId)
      return fail(400, "VALIDATION_ERROR", "Instance id is required.");

    const bodyRead = await readJsonBody<CancelRequestBody>(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    const reason =
      typeof bodyRead.value?.reason === "string"
        ? bodyRead.value.reason.trim()
        : "";

    return { instanceId, reason };
  },
  handler: async ({ tx, tenantId, auth, request, locals, prepared }) => {
    const { instanceId, reason } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
    const requestHash = computeRequestHash({ instanceId, reason });
    const correlationId = locals.correlationId;

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason is required (1-${MAX_REASON_LENGTH} characters).`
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

    try {
      await cancelWorkflowInstance(tx, {
        tenantId,
        instanceId,
        cancelledByTenantUserId: auth.context.tenantUserId,
        reason,
        correlationId
      });

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "workflow",
        action: "cancel",
        resourceType: "workflow_instance",
        resourceId: instanceId,
        severity: "warning",
        message: "Workflow instance cancelled.",
        attributes: { reason },
        correlationId
      });

      recordCounter("workflow_recovery_action_total", { action: "cancel" });

      const successResponse = ok({ instanceId }, { correlationId });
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
    } catch (error) {
      // tx-swallow-ok: The workflow module raises this domain error from
      // application code on a healthy transaction (it never catches a
      // database error beneath it), so returning here commits a valid
      // transaction.
      if (error instanceof WorkflowRecoveryError) {
        return fail(409, "INVALID_STATUS_TRANSITION", error.message);
      }
      throw error;
    }
  }
});
