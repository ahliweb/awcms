import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  leadScopeActorFor,
  scopedFunnelReport
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  disabledResponse,
  notFound
} from "../../../../../modules/crm-leads/application/route-support";
import {
  validateFunnelQuery,
  type FunnelQuery
} from "../../../../../modules/crm-leads/domain/crm-lead-funnel";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";

/**
 * `GET /api/v1/crm-leads/reports/funnel` (Issue #1681, ADR-0153 test T-R1,
 * ADR-0194) — the lead funnel projection: counts of the append-only lead
 * transitions per pipeline revision, business-zone day, transition kind and
 * target category, every figure stamped with the `definitionVersion` it was
 * counted under and the `asOf` instant of the last refresh. Aggregates only: no
 * lead, person, reason or actor.
 *
 * Needs `reports.read`. ADR-0181 section 5: a count of a scope the caller is
 * confined from is a leak, so the pipelines are resolved by `scopedFunnelReport`
 * (the route cannot pass its own) and a CONFINED caller is answered from the
 * pipelines it covers only, never a tenant-wide total. A confined caller that
 * covers nothing, or names a pipeline it does not cover or that does not exist,
 * gets the uniform `404` of the lead routes.
 */
export const GET = defineTenantRoute<FunnelQuery>({
  workClass: "interactive",
  prepare: ({ url, now }) => {
    const query = validateFunnelQuery(url.searchParams, now);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_LEADS_GUARDS.readReports,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const report = await scopedFunnelReport(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readReports,
      context.prepared
    );

    return report === null ? notFound("Pipeline") : ok(report);
  }
});
