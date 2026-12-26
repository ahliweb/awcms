import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { createCrmLeadPortAdapter } from "../../../../../../modules/crm-leads/application/crm-lead-port-adapter";
import { createCrmLeadScopePort } from "../../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { refuseUnlessLeadStopVisible } from "../../../../../../modules/crm-follow-up/application/follow-up-scope";
import {
  asUuid,
  auditCrmFollowUp,
  badId,
  mutationRefusal,
  prepareMutation,
  runIdempotent,
  staffTaskRefusal,
  tenantDisabledResponse
} from "../../../../../../modules/crm-follow-up/application/route-support";
import { createStaffTask } from "../../../../../../modules/crm-follow-up/application/staff-task";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import {
  validateStaffTask,
  type StaffTaskBody
} from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-validation";

/**
 * `POST /api/v1/crm-follow-up/leads/{leadId}/tasks` (Issue #2337, ADR-0159
 * addendum of 26 December 2026) — a dated follow-up task that a member of staff
 * makes for one lead, for themselves or for a colleague who can work on it.
 *
 * A reply does not refuse it. A closed lead, a withdrawn consent and a stop by
 * staff do: `409 CRM_FOLLOW_UP_LEAD_STOPPED` with `details.reason`. That is
 * decided when the task is made; a later stop (other than a reply) cancels it.
 *
 * The title is free text about a person. It is in the task and nowhere else, so
 * the answer, which is stored for a replay, does not repeat it.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: StaffTaskBody;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request }) => prepareMutation(request, validateStaffTask),
  authorize: CRM_FOLLOW_UP_GUARDS.createTasks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const leadId = asUuid(context.params.leadId);

    if (!leadId) return badId("leadId");

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    // The scope decision comes first, for every caller, and before the
    // idempotent runner below (ADR-0183 section 4). A lead that does not exist
    // answers a tenant-wide caller the same `404`, from the runner.
    const scopePort = createCrmLeadScopePort(context);
    const refusedScope = await refuseUnlessLeadStopVisible(
      scopePort,
      CRM_FOLLOW_UP_GUARDS.createTasks,
      leadId
    );

    if (refusedScope) return refusedScope;

    const actor = auth.context.tenantUserId;
    const { title, dueAt } = prepared.input;
    const assigneeTenantUserId = prepared.input.assigneeTenantUserId ?? actor;

    return runIdempotent(
      tx,
      tenantId,
      "crm_follow_up_staff_task",
      prepared.idempotencyKey,
      actor,
      // Hashed, never stored.
      { leadId, title, dueAt: dueAt.toISOString(), assigneeTenantUserId },
      async () => {
        const result = await createStaffTask(
          tx,
          tenantId,
          actor,
          leadId,
          { title, dueAt, assigneeTenantUserId },
          {
            leadPort: createCrmLeadPortAdapter(),
            eligibilityScope: (pipelineId) =>
              scopePort.eligibilityScope(pipelineId)
          },
          context.now
        );

        if (result.outcome !== "created") return staffTaskRefusal(result);

        await auditCrmFollowUp(context, {
          action: "crm_follow_up.task.create",
          resourceType: "crm_follow_up_task",
          resourceId: result.task.id,
          severity: "info",
          message: "Follow-up task created by staff.",
          attributes: { leadId, assigneeTenantUserId }
        });

        return {
          status: 201,
          body: {
            id: result.task.id,
            leadId,
            source: "staff",
            dueAt: result.task.dueAt.toISOString(),
            assigneeTenantUserId: result.task.assigneeTenantUserId,
            version: result.task.version
          }
        };
      }
    );
  }
});
