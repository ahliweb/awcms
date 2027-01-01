import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../../modules/_shared/api-response";
import {
  createNewDraftVersion,
  WorkflowDefinitionLifecycleError
} from "../../../../../../modules/workflow-approval/application/workflow-definition-directory";

const CREATE_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "create" as const
};

/**
 * `POST /api/v1/workflows/definitions/{id}/new-version` (Issue #747) —
 * the ONLY way to change an `active`/`retired` definition: forks its
 * current graph/facts into a NEW `draft` row (`version` = current max for
 * the workflow_key + 1). Not high-risk on its own (creates a draft,
 * changes nothing live) — no Idempotency-Key required, matching
 * `POST .../definitions` (plain create).
 */
export const POST = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CREATE_GUARD,
  prepare: ({ params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    return { id };
  },
  handler: async ({ tx, tenantId, auth, locals, prepared }) => {
    const { id } = prepared;

    try {
      const created = await createNewDraftVersion(
        tx,
        tenantId,
        id,
        auth.context.tenantUserId
      );

      return ok(
        {
          id: created.id,
          workflowKey: created.workflow_key,
          version: created.version,
          lifecycleStatus: created.lifecycle_status
        },
        { correlationId: locals.correlationId }
      );
    } catch (error) {
      // tx-swallow-ok: The workflow module raises this domain error from
      // application code on a healthy transaction (it never catches a
      // database error beneath it), so returning here commits a valid
      // transaction.
      if (error instanceof WorkflowDefinitionLifecycleError) {
        return fail(404, "RESOURCE_NOT_FOUND", error.message);
      }
      throw error;
    }
  }
});
