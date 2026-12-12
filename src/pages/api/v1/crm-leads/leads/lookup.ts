import { ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { lookupByContact } from "../../../../../modules/crm-leads/application/lead-directory";
import {
  coveredPipelineIds,
  leadScopeActorFor
} from "../../../../../modules/crm-leads/application/lead-scope";
import { lookupRateLimit } from "../../../../../modules/crm-leads/application/lookup-rate-limit";
import {
  auditCrmLeads,
  disabledResponse,
  readValidatedBody,
  requireRings
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateLookup,
  type LookupInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `POST /api/v1/crm-leads/leads/lookup` (ADR-0153 section 7) — find the leads
 * of THIS tenant holding a contact value, by EXACT keyed-hash match. A POST so
 * the value never sits in a URL, an access log or a proxy cache. Returns lead
 * and contact-point ids only. Audited (the value is never in the audit row).
 * Rate limited per authenticated principal (`lookup-rate-limit.ts`).
 */
export const POST = defineTenantRoute<LookupInput>({
  workClass: "interactive",
  prepare: ({ request }) => readValidatedBody(request, validateLookup),
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const rings = requireRings();

    if (rings instanceof Response) return rings;

    // The per-principal budget, before any database work (key: the
    // authenticated principal, never the tenant header).
    const refused = await lookupRateLimit(
      context.auth.context.tenantId,
      context.auth.context.tenantUserId
    );

    if (refused) return refused;

    // A confined caller finds leads of covered pipelines only (ADR-0181
    // section 5): that a contact value sits on another scope's lead is not
    // something this endpoint may say.
    const matches = await lookupByContact(
      context.tx,
      context.tenantId,
      context.prepared,
      rings,
      await coveredPipelineIds(
        leadScopeActorFor(context),
        CRM_LEADS_GUARDS.readLeads
      )
    );

    await auditCrmLeads(context, {
      action: "crm_leads.lead.lookup",
      resourceType: "crm_leads_lead",
      resourceId: null,
      severity: "info",
      message: "Leads looked up by contact value.",
      attributes: { kind: context.prepared.kind, matchCount: matches.length }
    });

    return ok({ items: matches });
  }
});
