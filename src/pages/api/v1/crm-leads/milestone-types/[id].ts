import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { updateMilestoneType } from "../../../../../modules/crm-leads/application/milestone-directory";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  versionConflict
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateUpdateMilestoneType,
  type UpdateMilestoneTypeInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `PATCH /api/v1/crm-leads/milestone-types/{id}` (Issue #1680) — relabel a
 * milestone type, change whether it needs evidence, or archive and reactivate
 * it. The code never changes and a type is never deleted: archiving stops new
 * records and keeps every old one meaningful. Needs `expectedVersion`
 * (`409 VERSION_CONFLICT`) and an `Idempotency-Key`; high-risk
 * (`milestones.configure`), audited at `warning` with the names of the fields
 * that changed. A request that changes nothing writes nothing and audits nothing.
 * TENANT-WIDE callers only (audit M3): a caller confined by business scope is
 * `403 ACCESS_DENIED` before the id is looked up, so an unknown id and a known
 * one answer alike.
 */
export const PATCH = defineTenantRoute<{
  idempotencyKey: string;
  input: UpdateMilestoneTypeInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, validateUpdateMilestoneType),
  authorize: CRM_LEADS_GUARDS.configureMilestones,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    // Tenant-wide configuration: a caller confined by business scope is
    // refused before anything is read, so the answer is the same whatever the
    // id or the replay (audit M3, ADR-0181 section 8).
    const confined = await refuseUnlessTenantWide(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.configureMilestones
    );

    if (confined) return confined;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_milestone_type_update",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await updateMilestoneType(
          tx,
          tenantId,
          actor,
          id,
          prepared.input
        );

        if (result.outcome === "not_found") return notFound("Milestone type");
        if (result.outcome === "version_conflict") {
          return versionConflict(result.currentVersion);
        }

        if (result.changed.length > 0) {
          await auditCrmLeads(context, {
            action: "crm_leads.milestone_type.update",
            resourceType: "crm_leads_milestone_type",
            resourceId: id,
            severity: "warning",
            message: "Milestone type changed.",
            attributes: {
              code: result.type.code,
              fields: result.changed,
              status: result.type.status
            }
          });
        }

        return { status: 200, body: result.type };
      }
    );
  }
});
