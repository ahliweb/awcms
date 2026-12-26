import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  leadScopeActorFor,
  scopedStageCounts
} from "../../../../../modules/crm-leads/application/lead-scope";
import { disabledResponse } from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateStageCountsQuery,
  type StageCountsQuery
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/leads/stage-counts` (Issue #1673) — how many OPEN, live
 * leads sit in each stage category (always every one of the six, `0` where
 * none), and, when `pipelineId` names a pipeline, in each stage key of it. The
 * numbers of the lead list screen: the same filters as `GET /leads` (pipeline,
 * owner or `unassigned`, first `sourceKind`, part of the `name`) minus the stage category and the
 * paging, counted in SQL.
 *
 * Needs `leads.read`. ADR-0181 section 5: a count of a scope the caller is
 * confined from is a leak, so the covered pipelines are a predicate of the
 * counting statement itself (`scopedStageCounts` resolves them; the route cannot
 * pass its own), and a caller who covers nothing runs no query and gets zeros. Naming a pipeline outside the cover counts nothing, exactly like
 * naming a pipeline that does not exist: there is no count the caller may not
 * already see in the list.
 */
export const GET = defineTenantRoute<StageCountsQuery>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const query = validateStageCountsQuery(url.searchParams);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    // ONE function carries the covered pipelines into the counting statement
    // (audit M4); the route hands it only the filters of the request.
    return ok(
      await scopedStageCounts(
        leadScopeActorFor(context),
        CRM_LEADS_GUARDS.readLeads,
        context.prepared
      )
    );
  }
});
