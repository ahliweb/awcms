import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  created,
  fail,
  ok
} from "../../../../../../modules/_shared/api-response";
import {
  addNote,
  listNotes
} from "../../../../../../modules/omnichannel-inbox/application/note-directory";
import {
  asUuid,
  auditInbox,
  badId,
  customerUnreachable,
  disabledResponse,
  notFound,
  personOnlyRefusal,
  readValidatedBody,
  visibilityFor
} from "../../../../../../modules/omnichannel-inbox/application/route-support";
import { OMNICHANNEL_INBOX_GUARDS } from "../../../../../../modules/omnichannel-inbox/domain/inbox-constants";
import type { NoteCode } from "../../../../../../modules/omnichannel-inbox/domain/inbox-constants";
import { validateNoteBody } from "../../../../../../modules/omnichannel-inbox/domain/inbox-validation";

/**
 * `GET /api/v1/omnichannel-inbox/conversations/{id}/notes` — the internal notes
 * of a conversation the caller may see (`notes.read`): closed code, author id
 * and time, newest first, at most 100. Never text. Unknown, foreign and
 * invisible conversations are one `404`.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  prepare: () => disabledResponse() ?? undefined,
  authorize: OMNICHANNEL_INBOX_GUARDS.readNotes,
  handler: async (context) => {
    const id = asUuid(context.params.id);

    if (!id) return badId();

    const notes = await listNotes(
      context.tx,
      context.tenantId,
      id,
      await visibilityFor(context, OMNICHANNEL_INBOX_GUARDS.readNotes)
    );

    return notes === null ? notFound("Conversation") : ok({ items: notes });
  }
});

/**
 * `POST /api/v1/omnichannel-inbox/conversations/{id}/notes` — add an internal
 * note (`notes.create`, a signed-in person). The body is exactly `{ code }`
 * with a code from the fixed platform list: there is no field that could carry
 * text. Append-only; does not change the conversation's work state or version.
 * At most 100 notes per conversation (`409 NOTE_LIMIT_REACHED`); a withdrawn
 * customer's conversation takes none (`409 CUSTOMER_UNREACHABLE`). Audited with
 * the note id only (the code stays in the table). Not idempotency-keyed: it is
 * a bounded, append-only, closed-code mark, like a tag change.
 */
export const POST = defineTenantRoute<{ code: NoteCode }>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (personOnlyRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: async ({ request }) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return readValidatedBody(request, validateNoteBody);
  },
  authorize: OMNICHANNEL_INBOX_GUARDS.createNotes,
  handler: async (context) => {
    const refused = personOnlyRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const result = await addNote(
      context.tx,
      context.tenantId,
      id,
      await visibilityFor(context, OMNICHANNEL_INBOX_GUARDS.createNotes),
      context.auth.context.tenantUserId,
      context.prepared.code
    );

    switch (result.outcome) {
      case "not_found":
        return notFound("Conversation");
      case "customer_unreachable":
        return customerUnreachable();
      case "note_limit_reached":
        return fail(
          409,
          "NOTE_LIMIT_REACHED",
          "This conversation has reached its limit of internal notes."
        );
      default:
        break;
    }

    await auditInbox(context, {
      action: "omnichannel_inbox.conversation.note_added",
      resourceType: "omnichannel_inbox_conversation",
      resourceId: id,
      severity: "info",
      message: "Inbox conversation internal note added.",
      // The note id only: the closed code stays in the append-only table.
      attributes: { noteId: result.note.id }
    });

    return created({ note: result.note });
  }
});
