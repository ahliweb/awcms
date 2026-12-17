import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  listLeadMilestones,
  recordLeadMilestone
} from "../../../../../../modules/crm-leads/application/milestone-directory";
import {
  fetchLeadScope,
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  disabledResponse,
  leadWriteRefusalResponse,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  MAX_MILESTONES_PER_LEAD
} from "../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateRecordMilestone,
  type RecordMilestoneInput
} from "../../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/leads/{id}/milestones` (Issue #1680) — the milestones
 * recorded on one lead, latest occurrence first (at most 100, so no cursor),
 * each with its type's code and label. Needs `leads.read`. A lead outside the
 * caller's business scope is the same uniform `404` as a lead that does not
 * exist (ADR-0181): a milestone has no scope of its own, it is the lead's.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const lead = await fetchLeadScope(context.tx, context.tenantId, id);

    if (!lead.found) return notFound("Lead");

    return ok({
      items: await listLeadMilestones(context.tx, context.tenantId, id),
      limit: MAX_MILESTONES_PER_LEAD
    });
  }
});

/**
 * `POST /api/v1/crm-leads/leads/{id}/milestones` — record a milestone on an open
 * lead: an ACTIVE type of the tenant, when it happened (never in the future) and
 * an opaque evidence reference, required when the type demands one. Append-only:
 * a mistaken record is answered by a later one, never edited. Needs
 * `leads.update`, the tenant switch on and an `Idempotency-Key`. The business
 * scope is decided BEFORE the idempotent runner, so a replay of a caller who
 * lost the scope answers the `404`, not the stored success.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: RecordMilestoneInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) => prepareMutation(request, validateRecordMilestone),
  authorize: CRM_LEADS_GUARDS.updateLeads,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.updateLeads,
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
      "crm_leads_lead_milestone_record",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await recordLeadMilestone(
          tx,
          tenantId,
          actor,
          id,
          prepared.input
        );

        switch (result.outcome) {
          case "type_not_found":
            return fail(
              422,
              "MILESTONE_TYPE_NOT_FOUND",
              "The milestone type does not exist in this tenant."
            );
          case "type_archived":
            return fail(
              409,
              "MILESTONE_TYPE_ARCHIVED",
              "This milestone type is archived and takes no new record."
            );
          case "evidence_required":
            return fail(
              422,
              "EVIDENCE_REF_REQUIRED",
              "This milestone type requires an evidence reference."
            );
          case "limit_reached":
            return fail(
              409,
              "LEAD_MILESTONES_LIMIT_REACHED",
              "This lead already has the most milestones it can hold."
            );
          case "recorded":
            break;
          default:
            return leadWriteRefusalResponse(result)!;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead_milestone.record",
          resourceType: "crm_leads_lead_milestone",
          resourceId: result.milestoneId,
          severity: "info",
          message: "Milestone recorded on a lead.",
          attributes: {
            leadId: id,
            milestoneTypeId: prepared.input.milestoneTypeId,
            hasEvidence: prepared.input.evidenceRef !== null
          }
        });

        return {
          status: 201,
          body: {
            leadId: id,
            milestoneId: result.milestoneId,
            recordedAt: result.recordedAt
          }
        };
      }
    );
  }
});
