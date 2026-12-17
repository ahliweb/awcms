import { fail, ok } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  addLeadNote,
  listLeadNotes
} from "../../../../../../../modules/crm-leads/application/lead-notes";
import {
  fetchLeadScope,
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  leadWriteRefusalResponse,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  MAX_LIVE_NOTES_PER_LEAD
} from "../../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateAddLeadNote,
  type AddLeadNoteInput
} from "../../../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/leads/{id}/notes` (Issue #1677) — the live staff notes
 * of one lead, newest first. THE one read that carries the free text: no other
 * response (the lead, a write, an event, an audit row) ever does. At most
 * `MAX_LIVE_NOTES_PER_LEAD` items, so there is no cursor. Needs `notes.read` and
 * a signed-in person (free text that may name a prospect is never handed to a
 * machine credential). A lead outside the caller's business scope is the same
 * `404` as a lead that does not exist (ADR-0181).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readNotes,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readNotes,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const lead = await fetchLeadScope(context.tx, context.tenantId, id);

    if (!lead.found) return notFound("Lead");

    return ok({
      items: await listLeadNotes(context.tx, context.tenantId, id),
      limit: MAX_LIVE_NOTES_PER_LEAD
    });
  }
});

/**
 * `POST /api/v1/crm-leads/leads/{id}/notes` — add a staff note to an open lead.
 * `Idempotency-Key` required. The answer carries ids and the time only, never
 * the text, so the stored replay body holds none of it; the audit row carries
 * ids only. `409 LEAD_NOTES_LIMIT_REACHED` past the per-lead bound.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: AddLeadNoteInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) => prepareMutation(request, validateAddLeadNote),
  authorize: CRM_LEADS_GUARDS.createNotes,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.createNotes,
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
      "crm_leads_lead_note_create",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await addLeadNote(
          tx,
          tenantId,
          actor,
          id,
          prepared.input.body
        );

        if (result.outcome === "limit_reached") {
          return fail(
            409,
            "LEAD_NOTES_LIMIT_REACHED",
            "This lead already has the most notes it can hold; delete one first."
          );
        }

        if (result.outcome !== "added") {
          return leadWriteRefusalResponse(result)!;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead_note.create",
          resourceType: "crm_leads_lead_note",
          resourceId: result.noteId,
          severity: "info",
          message: "Staff note added to a lead.",
          attributes: { leadId: id }
        });

        return {
          status: 201,
          body: {
            leadId: id,
            noteId: result.noteId,
            createdAt: result.createdAt
          }
        };
      }
    );
  }
});
