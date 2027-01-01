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
  publishWorkflowDefinition,
  InvalidWorkflowGraphError,
  WorkflowDefinitionLifecycleError
} from "../../../../../../modules/workflow-approval/application/workflow-definition-directory";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";

const PUBLISH_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "publish" as const
};
const IDEMPOTENCY_SCOPE = "workflow_definition_publish";

/**
 * `POST /api/v1/workflows/definitions/{id}/publish` (Issue #747) —
 * transitions `draft` -> `active`, retiring any previously-`active`
 * version of the same `workflow_key` in the SAME transaction. High-risk
 * (changes what future instances pin to) — requires `Idempotency-Key`.
 */
export const POST = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: PUBLISH_GUARD,
  prepare: ({ params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    return { id };
  },
  handler: async ({ tx, tenantId, auth, request, locals, prepared }) => {
    const { id } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
    const requestHash = computeRequestHash({ id, action: "publish" });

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
      const published = await publishWorkflowDefinition(tx, {
        tenantId,
        definitionId: id,
        publishedByTenantUserId: auth.context.tenantUserId
      });

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "workflow",
        action: "publish",
        resourceType: "workflow_definition",
        resourceId: published.id,
        severity: "warning",
        message: `Workflow definition "${published.workflow_key}" v${published.version} published.`,
        attributes: {
          workflowKey: published.workflow_key,
          version: published.version
        },
        correlationId: locals.correlationId
      });

      const successResponse = ok(
        {
          id: published.id,
          workflowKey: published.workflow_key,
          version: published.version,
          lifecycleStatus: published.lifecycle_status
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
      if (error instanceof InvalidWorkflowGraphError) {
        return fail(400, "VALIDATION_ERROR", error.message, {}, error.errors);
      }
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
