---
"awcms": minor
---

feat(omnichannel_inbox): internal staff notes with a closed code, no free text (#1668, ADR-0160 K19.13).

A staff member can mark an inbox conversation with a code from a fixed platform list (`needs_follow_up`, `waiting_on_customer`, `escalated_to_supervisor`, and seven more); the note is the code, the author and the time. `GET` and `POST /api/v1/omnichannel-inbox/conversations/{id}/notes` (new permissions `omnichannel_inbox.notes.read` and `.create`, seeded by `sql/601`, default-deny, scope-confined like the conversation). `sql/600` adds `awcms_inbox_notes` (RLS FORCE, append-only for the runtime role, removed with its conversation) whose CHECK holds the same code list and a shape pattern, so the database refuses an unknown code; a test pins the CHECK equal to `NOTE_CODES`. At most 100 notes per conversation; a withdrawn customer's conversation takes none. The audit event names the note id only, no domain event is emitted and the conversation's version does not move. The conversation screen gains an "Internal notes" section (a select of codes, no text input). English and Indonesian labels added. Adding a code later is one PR (one entry, one label, one small migration).
