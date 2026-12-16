import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../../modules/crm-leads/application/lead-scope";
import { unlinkLeadFromProfile } from "../../../../../../../modules/crm-leads/application/profile-link-directory";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent
} from "../../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateRemoveProfileLink,
  type RemoveProfileLinkInput
} from "../../../../../../../modules/crm-leads/domain/profile-link";

/**
 * `POST /api/v1/crm-leads/leads/{id}/profile-link/revoke` (Issue #1678) — remove
 * the link between a lead and its canonical profile. The link row is DELETED (it
 * would otherwise hold the profile out of its own retention for ever, `sql/941`);
 * the facts of the removal live in the audit row (ids, the closed reason, and the
 * evidence the link rested on). High-risk: `Idempotency-Key`, a signed-in person
 * only, audited at warning. Not gated by the tenant switch (removing is the safe
 * direction) and allowed for a deleted or anonymised lead. A lead with no link,
 * or outside the caller's scope, answers `404`. Requires
 * `crm_leads.profile_links.revoke`.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: RemoveProfileLinkInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) => prepareMutation(request, validateRemoveProfileLink),
  authorize: CRM_LEADS_GUARDS.revokeProfileLinks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.revokeProfileLinks,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_profile_link_revoke",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const removed = await unlinkLeadFromProfile(tx, tenantId, id);

        if (!removed) return notFound("Profile link");

        await auditCrmLeads(context, {
          action: "crm_leads.profile_link.revoke",
          resourceType: "crm_leads_profile_link",
          resourceId: removed.id,
          severity: "warning",
          message:
            "The link between a lead and a canonical profile was removed.",
          attributes: {
            leadId: id,
            profileId: removed.profileId,
            evidenceId: removed.evidenceId,
            method: removed.method,
            linkedBy: removed.linkedBy,
            linkedAt: removed.linkedAt,
            reason: prepared.input.reason
          }
        });

        return { status: 200, body: { leadId: id, revoked: true } };
      }
    );
  }
});
