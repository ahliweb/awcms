/**
 * Internal staff notes of an inbox conversation (Issue #1668, ADR-0160 K19.13).
 *
 * A note is a CLOSED CODE from the fixed platform list (`NOTE_CODES`), the
 * author and the time: no text, no customer reference. Append-only (the runtime
 * role has no UPDATE or DELETE, sql/600). Both reads and writes go through the
 * same VISIBILITY filter as the conversation itself, so a conversation the
 * caller may not see answers exactly like one that does not exist.
 *
 * Adding a note does not touch the conversation's work state: it takes the row
 * lock (so the per-conversation bound holds under concurrency) but never moves
 * `version`, never writes the history and sends nothing.
 */
import {
  MAX_NOTES_PER_CONVERSATION,
  type NoteCode
} from "../domain/inbox-constants";
import {
  fetchVisibleRow,
  type ConversationVisibility
} from "./conversation-directory";

export type NoteView = {
  id: string;
  code: NoteCode;
  authorTenantUserId: string | null;
  createdAt: string;
};

type NoteRow = {
  id: string;
  code: NoteCode;
  author_tenant_user_id: string | null;
  created_at: Date;
};

const toView = (row: NoteRow): NoteView => ({
  id: row.id,
  code: row.code,
  authorTenantUserId: row.author_tenant_user_id,
  createdAt: row.created_at.toISOString()
});

/** Newest first; bounded by `MAX_NOTES_PER_CONVERSATION`, so it needs no cursor. */
export async function listNotes(
  tx: Bun.SQL,
  tenantId: string,
  conversationId: string,
  visibility: ConversationVisibility
): Promise<NoteView[] | null> {
  const row = await fetchVisibleRow(
    tx,
    tenantId,
    conversationId,
    visibility,
    false
  );

  if (!row) return null;

  const rows = (await tx`
    SELECT id, code, author_tenant_user_id, created_at
    FROM awcms_inbox_notes
    WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId}
    ORDER BY created_at DESC, id DESC
    LIMIT ${MAX_NOTES_PER_CONVERSATION}
  `) as NoteRow[];

  return rows.map(toView);
}

export type AddNoteOutcome =
  | { outcome: "created"; note: NoteView }
  | { outcome: "not_found" }
  | { outcome: "customer_unreachable" }
  | { outcome: "note_limit_reached" };

/**
 * Appends a note. A withdrawn customer's conversation takes none (fail-closed:
 * a withdrawal ends the work on it). The count and the insert run under the
 * conversation row lock, so two writers cannot both pass the bound.
 */
export async function addNote(
  tx: Bun.SQL,
  tenantId: string,
  conversationId: string,
  visibility: ConversationVisibility,
  actorTenantUserId: string,
  code: NoteCode
): Promise<AddNoteOutcome> {
  const row = await fetchVisibleRow(
    tx,
    tenantId,
    conversationId,
    visibility,
    true
  );

  if (!row) return { outcome: "not_found" };

  if (row.customer_state === "withdrawn") {
    return { outcome: "customer_unreachable" };
  }

  const counted = (await tx`
    SELECT count(*)::int AS total FROM awcms_inbox_notes
    WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId}
  `) as { total: number }[];

  if ((counted[0]?.total ?? 0) >= MAX_NOTES_PER_CONVERSATION) {
    return { outcome: "note_limit_reached" };
  }

  const inserted = (await tx`
    INSERT INTO awcms_inbox_notes
      (tenant_id, conversation_id, code, author_tenant_user_id)
    VALUES (${tenantId}, ${conversationId}, ${code}, ${actorTenantUserId})
    RETURNING id, code, author_tenant_user_id, created_at
  `) as NoteRow[];

  return { outcome: "created", note: toView(inserted[0]!) };
}
