import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { LEGAL_HOLD_ACTIVE_CODE } from "../../../../../../lib/retention/manual-purge-legal-hold";
import { legalHoldGuardPortAdapter } from "../../../../../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { anonymizeLead } from "../../../../../../modules/crm-leads/application/lead-directory";
import {
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  readIdempotencyKey,
  requireConditionalStepUp,
  runIdempotent
} from "../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../modules/crm-leads/domain/crm-leads-constants";

/**
 * `POST /api/v1/crm-leads/leads/{id}/anonymize` (ADR-0153 section 7, ADR-0094)
 * — anonymising ERASURE at a data subject's request: the display name, every
 * contact point, every free-text reason and note, and the evidence reference
 * of every milestone are erased irreversibly;
 * the lead row, its stage, source touches, transition and conversion facts are
 * kept so reported funnel counts do not change. Leads this one absorbed by
 * merge are listed in `survivorOfLeadIds` so the controller can erase them too.
 * High-risk: `Idempotency-Key`, audited at warning (no value in the audit row).
 * A legal hold wins: `409 LEGAL_HOLD_ACTIVE`, nothing erased.
 *
 * Irreversible, so it is its own permission, `crm_leads.leads.anonymize`
 * (Issue #1868), NOT `leads.delete` (the reversible soft delete), and that
 * permission `requiresMfaEnrolment` (ADR-0141): the chokepoint refuses a holder
 * with no active factor (`403 MFA_ENROLMENT_REQUIRED`) before this handler
 * runs. Everyone it admits has a factor, so the conditional step-up below
 * (`403 STEP_UP_REQUIRED`, Issue #1761, ADR-0141 section 4) always applies to
 * them: a FRESH second-factor proof, never `requireStepUp` unconditionally.
 * Both refusals are decided BEFORE the lead id is looked up and before the idempotent
 * runner, so the answer does not depend on the id (no existence oracle behind
 * the uniform `404`) and a replayed key never answers a stored success to a
 * stale session.
 */
export const POST = defineTenantRoute<{ idempotencyKey: string }>({
  workClass: "interactive",
  prepare: ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    return idempotencyKey instanceof Response
      ? idempotencyKey
      : { idempotencyKey };
  },
  authorize: CRM_LEADS_GUARDS.anonymizeLeads,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const stepUpRefusal = await requireConditionalStepUp(context);

    if (stepUpRefusal) return stepUpRefusal;

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.anonymizeLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_lead_anonymize",
      prepared.idempotencyKey,
      actor,
      { id },
      async () => {
        const result = await anonymizeLead(
          tx,
          tenantId,
          actor,
          id,
          legalHoldGuardPortAdapter
        );

        if (result.outcome === "not_found") return notFound("Lead");

        // A returned `Response` is not stored: the same key works once the hold
        // is released.
        if (result.outcome === "held") {
          await auditCrmLeads(context, {
            action: "crm_leads.lead.anonymize_refused_legal_hold",
            resourceType: "crm_leads_lead",
            resourceId: id,
            severity: "warning",
            message: "Anonymization refused: an active legal hold applies."
          });

          return fail(
            409,
            LEGAL_HOLD_ACTIVE_CODE,
            "An active legal hold applies to this data, so it cannot be erased. Release the hold first."
          );
        }

        if (result.outcome === "already_anonymized") {
          return fail(
            409,
            "LEAD_ALREADY_ANONYMIZED",
            "The lead is already anonymised."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead.anonymize",
          resourceType: "crm_leads_lead",
          resourceId: id,
          severity: "warning",
          message: "Lead anonymised (erasure).",
          attributes: {
            erasedContactPoints: result.erasedContactPoints,
            erasedNotes: result.erasedNotes,
            erasedExtensionValues: result.erasedExtensionValues,
            erasedMilestoneEvidence: result.erasedMilestoneEvidence,
            survivorOfLeadCount: result.survivorOfLeadIds.length
          }
        });

        return {
          status: 200,
          body: {
            id,
            anonymized: true,
            erasedContactPoints: result.erasedContactPoints,
            erasedNotes: result.erasedNotes,
            erasedExtensionValues: result.erasedExtensionValues,
            erasedMilestoneEvidence: result.erasedMilestoneEvidence,
            survivorOfLeadIds: result.survivorOfLeadIds
          }
        };
      }
    );
  }
});
