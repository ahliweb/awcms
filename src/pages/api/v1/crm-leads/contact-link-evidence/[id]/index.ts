import { ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { fetchContactLink } from "../../../../../../modules/crm-leads/application/contact-link-evidence-directory";
import {
  leadScopeActorFor,
  refuseUnlessRecordVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  badId,
  disabledResponse,
  notFound
} from "../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../modules/crm-leads/domain/crm-leads-constants";

/**
 * `GET /api/v1/crm-leads/contact-link-evidence/{id}` (Issue #1500) — one link
 * evidence row. An id in another tenant answers like a missing one. Requires
 * `crm_leads.contact_links.read`.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readContactLinks,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const link = await fetchContactLink(context.tx, context.tenantId, id);

    // A confined caller reaches a link only through a covered lead (ADR-0181
    // section 4); a link of another scope answers like a missing one.
    const scopeRefusal = await refuseUnlessRecordVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readContactLinks,
      "Contact link",
      async () => (link ? [link.leadId] : null)
    );

    if (scopeRefusal) return scopeRefusal;

    return link ? ok(link) : notFound("Contact link");
  }
});
