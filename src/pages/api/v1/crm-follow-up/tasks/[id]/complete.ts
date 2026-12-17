import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { createCrmLeadScopePort } from "../../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { refuseUnlessTaskVisible } from "../../../../../../modules/crm-follow-up/application/follow-up-scope";
import {
  asUuid,
  auditCrmFollowUp,
  badId,
  mutationRefusal,
  prepareMutation,
  runIdempotent,
  taskCloseRefusal,
  tenantDisabledResponse
} from "../../../../../../modules/crm-follow-up/application/route-support";
import { completeTask } from "../../../../../../modules/crm-follow-up/application/task-engine";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import {
  validateCompleteTask,
  type CompleteTaskInput
} from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-validation";

/**
 * `POST /api/v1/crm-follow-up/tasks/{id}/complete` (Issue #1165) — close an
 * open or escalated task with a CLOSED outcome (`reached`, `no_answer`,
 * `rescheduled`, `not_interested`, `other`; no free text). Its pending notices
 * are cancelled. `Idempotency-Key`, `expectedVersion` (`409 VERSION_CONFLICT`),
 * `409 TASK_CLOSED` for a closed task, audited.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: CompleteTaskInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) => prepareMutation(request, validateCompleteTask),
  authorize: CRM_FOLLOW_UP_GUARDS.updateTasks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    // ADR-0183 section 4: decided BEFORE the idempotent runner and before the
    // version is looked at, so a replayed key after the scope was removed, a
    // stale `expectedVersion` and a missing task all answer the same `404`.
    const refusedScope = await refuseUnlessTaskVisible(
      createCrmLeadScopePort(context),
      CRM_FOLLOW_UP_GUARDS.updateTasks,
      tx,
      tenantId,
      id
    );

    if (refusedScope) return refusedScope;

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_follow_up_task_complete",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await completeTask(
          tx,
          tenantId,
          actor,
          id,
          prepared.input
        );
        if (result.outcome !== "completed" && result.outcome !== "cancelled") {
          // Every non-success outcome has a refusal.
          return taskCloseRefusal(result)!;
        }

        await auditCrmFollowUp(context, {
          action: "crm_follow_up.task.complete",
          resourceType: "crm_follow_up_task",
          resourceId: id,
          severity: "info",
          message: "Follow-up task completed.",
          attributes: { outcome: prepared.input.outcome }
        });

        return { status: 200, body: result.task };
      }
    );
  }
});
