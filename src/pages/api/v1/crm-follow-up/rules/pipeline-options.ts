import { ok } from "../../../../../modules/_shared/api-response";
import { createCrmLeadScopePort } from "../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { disabledResponse } from "../../../../../modules/crm-follow-up/application/route-support";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import { listPipelineOptions } from "../../../../../modules/crm-leads/application/pipeline-directory";

/**
 * `GET /api/v1/crm-follow-up/rules/pipeline-options` — the pipelines the rule
 * editor's trigger filter (and the simulation's sample event) may name
 * (Issue #1486).
 *
 * Requires `crm_follow_up.rules.read`, NOT `crm_leads` access: authoring a rule
 * must not require reading leads or pipelines in full. Returns id, code and
 * name of ACTIVE pipelines only (at most 200) — no scope, time zone, stages or
 * revision. `crm_follow_up` reads nothing of `crm_leads` itself; the one
 * statement lives in the `crm_leads` directory (a declared dependency).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_FOLLOW_UP_GUARDS.readRules,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    // ADR-0183 section 2 / Owner decision 7: a confined caller is offered only
    // the pipelines it covers, and never a tenant-wide pipeline.
    const covered = await createCrmLeadScopePort(context).coveredPipelineIds(
      CRM_FOLLOW_UP_GUARDS.readRules
    );
    const options = await listPipelineOptions(context.tx, context.tenantId);

    return ok({
      items:
        covered === null
          ? options
          : options.filter((option) => covered.includes(option.id))
    });
  }
});
