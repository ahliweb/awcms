import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  createMilestoneType,
  listMilestoneTypes
} from "../../../../../modules/crm-leads/application/milestone-directory";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent
} from "../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  MAX_MILESTONE_TYPES_PER_TENANT
} from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateCreateMilestoneType,
  type CreateMilestoneTypeInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/milestone-types` (Issue #1680) — the tenant's catalogue
 * of business milestone types, active and archived (at most 200, so no cursor).
 * Configuration like the pipeline catalogue: it holds no lead, so it needs
 * `leads.read` and is not narrowed by business scope (ADR-0181 section 8).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok({
      items: await listMilestoneTypes(context.tx, context.tenantId),
      limit: MAX_MILESTONE_TYPES_PER_TENANT
    });
  }
});

/**
 * `POST /api/v1/crm-leads/milestone-types` — add a milestone type (a code and a
 * label, and whether recording it needs an evidence reference). The code is
 * unique per tenant (`409 MILESTONE_TYPE_CODE_TAKEN`) and never changes. High-risk
 * (`milestones.configure`): `Idempotency-Key`, audited at `warning`. Like the
 * pipeline catalogue it may be prepared while the tenant switch is off.
 * TENANT-WIDE callers only (audit M3): a caller confined by business scope is
 * `403 ACCESS_DENIED` (`refuseUnlessTenantWide`), before anything is read and
 * before the idempotent runner, so a replayed key never answers a stored success.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: CreateMilestoneTypeInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, validateCreateMilestoneType),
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

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_milestone_type_create",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        const result = await createMilestoneType(
          tx,
          tenantId,
          actor,
          prepared.input
        );

        if (result.outcome === "code_taken") {
          return fail(
            409,
            "MILESTONE_TYPE_CODE_TAKEN",
            "This milestone code is already in use."
          );
        }

        if (result.outcome === "limit_reached") {
          return fail(
            409,
            "MILESTONE_TYPE_LIMIT_REACHED",
            "The tenant already has the most milestone types it can hold (archived types count)."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.milestone_type.create",
          resourceType: "crm_leads_milestone_type",
          resourceId: result.type.id,
          severity: "warning",
          message: "Milestone type created.",
          attributes: {
            code: result.type.code,
            requiresEvidence: result.type.requiresEvidence
          }
        });

        return { status: 201, body: result.type };
      }
    );
  }
});
