import { fail, ok } from "../../../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  readLeadSubjectExport,
  subjectExportCounts
} from "../../../../../../modules/crm-leads/application/lead-subject-export";
import {
  leadScopeActorFor,
  leadVisible,
  refuseUnlessLeadVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  requireConditionalStepUp
} from "../../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  CRM_LEADS_MODULE_KEY
} from "../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  SUBJECT_EXPORT_REASON_CODES,
  isSubjectExportReasonCode,
  validateLeadSubjectExport,
  type LeadSubjectExportInput,
  type SubjectExportReasonCode
} from "../../../../../../modules/crm-leads/domain/lead-subject-export";

const IDEMPOTENCY_SCOPE = "crm_leads_lead_subject_export";

/**
 * `POST /api/v1/crm-leads/leads/{id}/subject-export` (Issue #1684, ADR-0153
 * section 7 and T-P1; owner decision of 16 December 2026) — the data subject's
 * ACCESS export of ONE prospect. A prospect is not a tenant member, so the
 * per-member subject registry (ADR-0094) cannot reach them; as with the
 * erasure (`/anonymize`), the controller verifies the person out of band, finds
 * the lead (`POST /leads/lookup`) and exports THAT lead. One lead per call; the
 * leads related by merge are listed (only those the caller may see) so the
 * controller can answer each.
 *
 * Contents and what is withheld are in `lead-subject-export.ts`: contact points
 * in their stored MASKED form only (never decrypted), staff notes as metadata
 * only, no free text, no staff identifier, and a `withheld` list naming each
 * omission and why.
 *
 * Requires `crm_leads.leads.subject_export` (high-risk, `requiresMfaEnrolment`
 * ADR-0141: the chokepoint refuses a holder with no active factor, `403
 * MFA_ENROLMENT_REQUIRED`) and, for an enrolled holder, a FRESH step-up (`403
 * STEP_UP_REQUIRED`, ADR-0058, Issue #1761). Both are decided BEFORE the lead
 * id is looked up and before the idempotency record is read, so the answer does
 * not depend on the id (the uniform `404` of ADR-0181 has no oracle) and a
 * replayed key never answers to a stale session.
 *
 * - `Idempotency-Key`, a `reasonCode` from a closed list (`422
 *   REASON_CODE_INVALID` when missing or unknown; the code is stored in the
 *   audit row) and a `reason` (8 to 500 characters, never stored) are
 *   required. A machine credential is refused (a disclosure is an accountable act of a
 *   person).
 * - The lead must be one the caller may see for THIS key (ADR-0181); any other
 *   lead is the uniform `404`. The tenant switch does not apply (a request stays
 *   answerable after the module was switched off, as for the erasure).
 * - **No response body is stored.** The idempotency table lives 30 days outside
 *   the reach of an erasure, so it keeps only a keyed hash of the request; a
 *   replay re-reads the lead (it may have been erased since) and is audited as
 *   a disclosure again.
 * - **Audit at critical with counts only** (`crm_leads.lead.subject_export`):
 *   no name, contact value, reason or note; the reason CODE and the reason's
 *   length are recorded, not its text. The audit is written in the same transaction as the read, so if it
 *   fails nothing is returned.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: LeadSubjectExportInput & { reasonCode: SubjectExportReasonCode };
}>({
  rateLimit: { class: "costly_write" },
  workClass: "interactive",
  prepare: async ({ request }) => {
    const prepared = await prepareMutation(request, validateLeadSubjectExport);

    if (prepared instanceof Response) return prepared;

    // A missing or unknown code is a `422`, not the `400` of a malformed body:
    // the request is well formed but does not state a recognised purpose.
    if (!isSubjectExportReasonCode(prepared.input.reasonCode)) {
      return fail(
        422,
        "REASON_CODE_INVALID",
        "reasonCode is required and must be one of the listed codes.",
        {},
        [
          {
            field: "reasonCode",
            message: `reasonCode must be one of: ${SUBJECT_EXPORT_REASON_CODES.join(", ")}.`
          }
        ]
      );
    }

    return {
      idempotencyKey: prepared.idempotencyKey,
      input: {
        reason: prepared.input.reason,
        reasonCode: prepared.input.reasonCode
      }
    };
  },
  authorize: CRM_LEADS_GUARDS.subjectExportLeads,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const stepUpRefusal = await requireConditionalStepUp(context);

    if (stepUpRefusal) return stepUpRefusal;

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.subjectExportLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const { tx, tenantId, auth, prepared, locals } = context;
    const actor = auth.context.tenantUserId;
    const requestHash = computeRequestHash({
      actor,
      request: {
        id,
        reason: prepared.input.reason,
        reasonCode: prepared.input.reasonCode
      }
    });
    const idempotencyActor = userIdempotencyActor(actor);
    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      idempotencyActor
    );

    if (existing && existing.requestHash !== requestHash) {
      return fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used with a different request."
      );
    }

    const scopeActor = leadScopeActorFor(context);
    // Every related lead id is filtered through the SAME scope decision: a
    // confined caller never receives the id of a lead outside their scope.
    const data = await readLeadSubjectExport(tx, tenantId, id, (otherId) =>
      leadVisible(scopeActor, CRM_LEADS_GUARDS.subjectExportLeads, otherId)
    );

    if (!data) return notFound("Lead");

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor,
      moduleKey: CRM_LEADS_MODULE_KEY,
      action: "crm_leads.lead.subject_export",
      resourceType: "crm_leads_lead",
      resourceId: id,
      severity: "critical",
      message:
        "A lead's data was exported for a data subject's access request.",
      attributes: {
        ...subjectExportCounts(data),
        // A fixed code from a closed list, never free text.
        reasonCode: prepared.input.reasonCode,
        reasonLength: prepared.input.reason.length,
        replayed: existing !== null
      },
      ...(locals.correlationId ? { correlationId: locals.correlationId } : {})
    });

    if (!existing) {
      // A marker, never the body: the stored record outlives an erasure.
      await saveIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
        prepared.idempotencyKey,
        idempotencyActor,
        requestHash,
        200,
        { success: true, data: { id, disclosed: true }, meta: {} }
      );
    }

    return ok(data, {}, { "cache-control": "no-store" });
  }
});
