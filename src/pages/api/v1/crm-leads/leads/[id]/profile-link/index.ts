import { fail, ok } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  fetchLeadScope,
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../../modules/crm-leads/application/lead-scope";
import {
  fetchLeadProfileLink,
  linkLeadToProfile
} from "../../../../../../../modules/crm-leads/application/profile-link-directory";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateLinkProfile,
  type LinkProfileInput
} from "../../../../../../../modules/crm-leads/domain/profile-link";

/**
 * `GET /api/v1/crm-leads/leads/{id}/profile-link` (Issue #1678) — the canonical
 * profile a lead is linked to: ids, the evidence method and who linked it,
 * never a profile name or identifier (`link` is `null` when there is none). A
 * lead outside the caller's business scope is the same `404` as one that does
 * not exist (ADR-0181). Requires `crm_leads.profile_links.read`.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readProfileLinks,
  handler: async (context) => {
    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readProfileLinks,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const lead = await fetchLeadScope(context.tx, context.tenantId, id);

    if (!lead.found) return notFound("Lead");

    return ok({
      link: await fetchLeadProfileLink(context.tx, context.tenantId, id)
    });
  }
});

/**
 * `POST /api/v1/crm-leads/leads/{id}/profile-link` — link a lead to a canonical
 * profile AFTER a human verified it (ADR-0153 N2, owner decision O6). The body is
 * `{ profileId, evidenceId }`: the evidence must be a live `contact_link_evidence`
 * row of THIS lead, and its id and method become the link's provenance and
 * method (no new method). A signed-in person only (never a machine credential),
 * `Idempotency-Key`, audited at warning with ids and the method code. A missing
 * lead, evidence or profile (including a profile of another tenant, a deleted or
 * a merged one) all answer the SAME `404`; evidence recorded by a staff method is
 * `409 PROFILE_LINK_EVIDENCE_NOT_ACCEPTED`; `409 LEAD_ALREADY_LINKED` when the lead
 * has a link to another profile; the same link replays as `200 duplicate`.
 * Requires `crm_leads.profile_links.create`.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: LinkProfileInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) => prepareMutation(request, validateLinkProfile),
  authorize: CRM_LEADS_GUARDS.createProfileLinks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.createProfileLinks,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_profile_link_create",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await linkLeadToProfile(tx, tenantId, actor, {
          leadId: id,
          ...prepared.input
        });

        if (result.outcome === "not_found") {
          return notFound("Lead, evidence or profile");
        }

        if (result.outcome === "lead_merged") {
          return fail(
            409,
            "LEAD_MERGED",
            "This lead was merged into another; link the surviving lead."
          );
        }

        if (result.outcome === "evidence_not_accepted") {
          return fail(
            409,
            "PROFILE_LINK_EVIDENCE_NOT_ACCEPTED",
            "A link recorded by a staff member does not verify who the person is; use evidence of the customer's own act."
          );
        }

        if (result.outcome === "lead_already_linked") {
          return fail(
            409,
            "LEAD_ALREADY_LINKED",
            "This lead is already linked to a profile; remove that link first."
          );
        }

        if (result.outcome === "duplicate") {
          return {
            status: 200,
            body: { link: result.link, duplicate: true }
          };
        }

        await auditCrmLeads(context, {
          action: "crm_leads.profile_link.create",
          resourceType: "crm_leads_profile_link",
          resourceId: result.link.id,
          severity: "warning",
          message: "A lead was linked to a canonical profile.",
          attributes: {
            leadId: id,
            profileId: result.link.profileId,
            evidenceId: result.link.evidenceId,
            method: result.link.method
          }
        });

        return { status: 201, body: { link: result.link, duplicate: false } };
      }
    );
  }
});
