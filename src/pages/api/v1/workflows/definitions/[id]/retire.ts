import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import {
  retireWorkflowDefinition,
  WorkflowDefinitionLifecycleError
} from "../../../../../../modules/workflow-approval/application/workflow-definition-directory";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";

const RETIRE_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "retire" as const
};
const IDEMPOTENCY_SCOPE = "workflow_definition_retire";

/** `POST /api/v1/workflows/definitions/{id}/retire` (Issue #747) — voluntarily retires an `active` version without publishing a replacement. High-risk (stops new instances from starting against this workflowKey) — requires `Idempotency-Key`. */
export const POST = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: RETIRE_GUARD,
  prepare: ({ params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    return { id };
  },
  handler: async ({ tx, tenantId, auth, request, locals, prepared }) => {
    const { id } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
    const requestHash = computeRequestHash({ id, action: "retire" });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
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
      const retired = await retireWorkflowDefinition(tx, {
        tenantId,
        definitionId: id,
        retiredByTenantUserId: auth.context.tenantUserId
      });

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "workflow",
        action: "retire",
        resourceType: "workflow_definition",
        resourceId: retired.id,
        severity: "warning",
        message: `Workflow definition "${retired.workflow_key}" v${retired.version} retired.`,
        attributes: {
          workflowKey: retired.workflow_key,
          version: retired.version
        },
        correlationId: locals.correlationId
      });

      const successResponse = ok(
        {
          id: retired.id,
          workflowKey: retired.workflow_key,
          version: retired.version,
          lifecycleStatus: retired.lifecycle_status
        },
        { correlationId: locals.correlationId }
      );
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
      if (error instanceof WorkflowDefinitionLifecycleError) {
        if (error.message.includes("not found")) {
          return fail(404, "RESOURCE_NOT_FOUND", error.message);
        }
        return fail(409, "INVALID_STATUS_TRANSITION", error.message);
      }
      throw error;
    }
  }
});
