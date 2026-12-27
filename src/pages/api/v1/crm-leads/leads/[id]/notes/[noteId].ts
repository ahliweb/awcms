import { fail } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import { LEGAL_HOLD_ACTIVE_CODE } from "../../../../../../../lib/retention/manual-purge-legal-hold";
import { legalHoldGuardPortAdapter } from "../../../../../../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { eraseLeadNote } from "../../../../../../../modules/crm-leads/application/lead-notes";
import {
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  readIdempotencyKey,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../../modules/crm-leads/domain/crm-leads-constants";

/**
 * `DELETE /api/v1/crm-leads/leads/{id}/notes/{noteId}` (Issue #1677) — erase a
 * staff note: its text is removed for good (there is no restore) and a
 * tombstone stays. `Idempotency-Key` required, audited at warning with ids
 * only. A lead outside the caller's business scope is the `404` of a missing
 * lead; a note that is unknown, another lead's, or already erased is one
 * `404 Note`.
 */
export const DELETE = defineTenantRoute<{ idempotencyKey: string }>({
  workClass: "interactive",
  prepare: ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    return idempotencyKey instanceof Response
      ? idempotencyKey
      : { idempotencyKey };
  },
  authorize: CRM_LEADS_GUARDS.deleteNotes,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const noteId = asUuid(context.params.noteId);

    if (!noteId) return badId("noteId");

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.deleteNotes,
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
      "crm_leads_lead_note_delete",
      prepared.idempotencyKey,
      actor,
      { id, noteId },
      async () => {
        const result = await eraseLeadNote(
          tx,
          tenantId,
          actor,
          id,
          noteId,
          legalHoldGuardPortAdapter
        );

        if (result.outcome === "lead_not_found") return notFound("Lead");
        if (result.outcome === "note_not_found") return notFound("Note");
        // Not stored, so the same key works once the hold is released.
        if (result.outcome === "held") {
          await auditCrmLeads(context, {
            action: "crm_leads.lead_note.delete_refused_legal_hold",
            resourceType: "crm_leads_lead_note",
            resourceId: noteId,
            severity: "warning",
            message: "Note erasure refused: an active legal hold applies.",
            attributes: { leadId: id }
          });

          return fail(
            409,
            LEGAL_HOLD_ACTIVE_CODE,
            "An active legal hold applies to this data, so it cannot be erased. Release the hold first."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead_note.delete",
          resourceType: "crm_leads_lead_note",
          resourceId: noteId,
          severity: "warning",
          message: "Staff note erased.",
          attributes: { leadId: id }
        });

        return { status: 200, body: { leadId: id, noteId, erased: true } };
      }
    );
  }
});
