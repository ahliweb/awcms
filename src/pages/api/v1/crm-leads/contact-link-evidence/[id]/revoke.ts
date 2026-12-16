import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  fetchContactLinkLeadId,
  revokeContactLink
} from "../../../../../../modules/crm-leads/application/contact-link-evidence-directory";
import {
  leadScopeActorFor,
  refuseUnlessRecordVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent
} from "../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateRevokeContactLink,
  type RevokeContactLinkInput
} from "../../../../../../modules/crm-leads/domain/contact-link-evidence";

/**
 * `POST /api/v1/crm-leads/contact-link-evidence/{id}/revoke` (Issue #1500) —
 * revoke a link in place with a CLOSED reason code. The evidence row is KEPT
 * (soft revoke; nothing deletes it). High-risk: `Idempotency-Key`, a signed-in
 * person only, audited at warning. A second revoke is `409 ALREADY_REVOKED`; an
 * id in another tenant answers like a missing one. Not gated by the tenant
 * switch: revoking is the safe direction and must stay possible after the
 * module is switched off. Requires `crm_leads.contact_links.revoke`.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: RevokeContactLinkInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, (raw) => validateRevokeContactLink(raw)),
  authorize: CRM_LEADS_GUARDS.revokeContactLinks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    // A confined caller revokes a link only through a covered lead (ADR-0181
    // section 4), decided BEFORE the idempotent runner; any other link answers
    // like a missing one.
    const scopeRefusal = await refuseUnlessRecordVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.revokeContactLinks,
      "Contact link",
      async () => {
        const leadId = await fetchContactLinkLeadId(tx, tenantId, id);

        return leadId === null ? null : [leadId];
      }
    );

    if (scopeRefusal) return scopeRefusal;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_contact_link_revoke",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await revokeContactLink(
          tx,
          tenantId,
          actor,
          id,
          prepared.input.reason,
          context.locals.correlationId
        );

        if (result.outcome === "not_found") return notFound("Contact link");

        if (result.outcome === "already_revoked") {
          return fail(
            409,
            "ALREADY_REVOKED",
            "This contact link is already revoked."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.contact_link.revoke",
          resourceType: "crm_leads_contact_link",
          resourceId: id,
          severity: "warning",
          message: "A contact link was revoked.",
          attributes: { leadId: result.leadId, reason: prepared.input.reason }
        });

        return { status: 200, body: { id, revoked: true } };
      }
    );
  }
});
