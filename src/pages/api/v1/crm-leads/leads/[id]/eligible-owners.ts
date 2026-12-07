import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { fetchLeadView } from "../../../../../../modules/crm-leads/application/lead-directory";
import {
  eligibilityScopeOf,
  fetchLeadScope,
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  badId,
  mutationRefusal,
  notFound
} from "../../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  OWNER_ELIGIBILITY_PERMISSION_KEY
} from "../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  listEligibleStaff,
  validateEligibleStaffQuery,
  type EligibleStaffQuery
} from "../../../../../../modules/identity-access/application/eligible-staff-directory";
import { officeScopeHierarchyPortAdapter } from "../../../../../../modules/tenant-admin/application/office-scope-hierarchy-port-adapter";

/**
 * `GET /api/v1/crm-leads/leads/{id}/eligible-owners` — the staff who could be
 * made the owner of THIS lead (Issue #1672).
 *
 * Requires `leads.assign` and a signed-in person. An unknown, foreign, deleted,
 * merged or anonymised lead is one `404`. The list is the SET form of the write-time
 * rule (`POST .../assign` re-checks with the same statement): an active person
 * holding `leads.update` tenant-wide and not confined to a business scope. An
 * ineligible colleague is absent, exactly like one who does not exist, so this
 * is never a staff directory. Keyset-paginated, display name + id only.
 */
export const GET = defineTenantRoute<EligibleStaffQuery>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const query = validateEligibleStaffQuery(url.searchParams);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_LEADS_GUARDS.assignLeads,
  handler: async (context) => {
    // The deployment switch, then a machine credential (a person is accountable
    // for who may be handed a lead).
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.assignLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const lead = await fetchLeadView(context.tx, context.tenantId, id);

    if (!lead || lead.deletedAt || lead.status !== "open") {
      return notFound("Lead");
    }

    // A lead is never offered to a person who cannot see it (ADR-0181 section
    // 4): the eligible are those whose started assignment covers the lead's
    // pipeline scope, and for a tenant-wide pipeline nobody confined.
    const leadScope = await fetchLeadScope(context.tx, context.tenantId, id);

    return ok(
      await listEligibleStaff(
        context.tx,
        context.tenantId,
        {
          permissionKey: OWNER_ELIGIBILITY_PERMISSION_KEY,
          scope: eligibilityScopeOf(leadScope.found ? leadScope.scope : null)
        },
        context.prepared,
        context.now,
        officeScopeHierarchyPortAdapter
      )
    );
  }
});
