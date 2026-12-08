import { fail, ok } from "../../../../../modules/_shared/api-response";
import { createCrmLeadScopePort } from "../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import {
  refuseUncoveredRulePipeline,
  refuseUnlessLeadStopVisible
} from "../../../../../modules/crm-follow-up/application/follow-up-scope";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  disabledResponse,
  readValidatedBody
} from "../../../../../modules/crm-follow-up/application/route-support";
import { simulateRevision } from "../../../../../modules/crm-follow-up/application/simulation";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import {
  validateSimulate,
  type SimulateInput
} from "../../../../../modules/crm-follow-up/domain/crm-follow-up-validation";

/**
 * `POST /api/v1/crm-follow-up/rules/simulate` (Issue #1165, ADR-0159 section
 * 3) — evaluate a DRAFT revision against a sample trigger: would a task be
 * created, when would it be due and escalate over the draft's calendar, who
 * would it be assigned to, which notices would be scheduled when. With
 * `leadId`, also whether that lead's stop signals or live tasks would block
 * it. READ-ONLY: writes no task, action, notice, audit row or event, so it
 * needs no `Idempotency-Key` and works while the tenant switch is off.
 */
export const POST = defineTenantRoute<SimulateInput>({
  workClass: "interactive",
  prepare: ({ request }) => readValidatedBody(request, validateSimulate),
  authorize: CRM_FOLLOW_UP_GUARDS.readRules,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    // ADR-0183 section 2: a confined caller simulates only over pipelines it
    // covers, and the lead-keyed reads inside the simulation (the lead's stop
    // signals and live tasks) follow the lead routes' own rule, so the
    // simulation is not a side door around the list.
    const port = createCrmLeadScopePort(context);
    const { definition, trigger, leadId } = context.prepared;
    const guard = CRM_FOLLOW_UP_GUARDS.readRules;
    const refusedPipeline =
      (await refuseUncoveredRulePipeline(
        port,
        guard,
        definition.trigger.pipelineId
      )) ??
      (trigger.pipelineId === null
        ? null
        : await refuseUncoveredRulePipeline(port, guard, trigger.pipelineId));

    if (refusedPipeline) return refusedPipeline;

    if (leadId !== null) {
      const refusedLead = await refuseUnlessLeadStopVisible(
        port,
        guard,
        leadId
      );

      if (refusedLead) return refusedLead;
    }

    try {
      return ok(
        await simulateRevision(
          context.tx,
          context.tenantId,
          context.prepared,
          context.now
        )
      );
    } catch (error) {
      // A calendar that cannot place the instants (audit of PR #1266, LOW-3).
      if (error instanceof RangeError) {
        return fail(
          422,
          "CALENDAR_UNSCHEDULABLE",
          "The calendar has no working time for these offsets."
        );
      }

      throw error;
    }
  }
});
