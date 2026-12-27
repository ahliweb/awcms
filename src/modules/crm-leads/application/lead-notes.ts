/**
 * Staff notes on a lead (Issue #1677, ADR-0153 section 7).
 *
 * A note is free text a staff member wrote about a prospect, so it can carry
 * personal data. The owner's decision (6 December 2026): free text is allowed
 * with a bounded length; it is erased when the lead is anonymised; its
 * retention is the lead's; and it NEVER appears in an event, an audit row or a
 * log. What follows from that here:
 *
 * - The text is returned by exactly one read, `listLeadNotes` (guard
 *   `notes.read`), and by nothing else: not by `GET /leads/{id}`, not by the
 *   write endpoints (a write answers ids and counts, so the stored idempotent
 *   replay never holds the text).
 * - Deleting a note erases its text for good and keeps a tombstone (the row
 *   with who wrote it, when, who erased it and why). `sql/790` makes that the
 *   only change a note can undergo, and refuses `DELETE` for every role.
 * - A lead holds at most `MAX_LIVE_NOTES_PER_LEAD` live notes, counted under
 *   the lead's row lock, so the list is bounded by design and needs no cursor.
 * - Writing needs an open lead (the same precondition as every lead write);
 *   erasing a note does not, because erasing is the safe direction and a
 *   merged lead's note may still need to go.
 *
 * The anonymising erasure of the lead erases every note in the SAME
 * transaction (`anonymizeLead` in `lead-directory.ts`).
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { isLeadErasureHeld } from "./lead-legal-hold";
import { MAX_LIVE_NOTES_PER_LEAD } from "../domain/crm-leads-constants";
import {
  lockLead,
  writeRefusal,
  type LeadWriteRefusal
} from "./lead-directory";

type Sql = Bun.SQL;

export type LeadNoteView = {
  id: string;
  body: string;
  createdAt: string;
  /** The author, or `null` once that staff identity was severed. */
  createdBy: string | null;
};

type NoteRow = {
  id: string;
  body: string;
  created_at: Date;
  created_by: string | null;
};

/** The live notes of a lead, newest first: at most `MAX_LIVE_NOTES_PER_LEAD`, so no cursor. Tombstones are not listed. */
export async function listLeadNotes(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadNoteView[]> {
  const rows = (await tx`
    SELECT id, body, created_at, created_by
    FROM awcms_crm_lead_notes
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND erased_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT ${MAX_LIVE_NOTES_PER_LEAD}
  `) as NoteRow[];

  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by
  }));
}

/** The number of live notes of a lead, with no text: what the audit row and the screens' counters may carry. */
export async function countLiveLeadNotes(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<number> {
  const rows = (await tx`
    SELECT count(*)::int AS count
    FROM awcms_crm_lead_notes
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND erased_at IS NULL
  `) as { count: number }[];

  return rows[0]?.count ?? 0;
}

export type AddLeadNoteResult =
  | { outcome: "added"; noteId: string; createdAt: string }
  | { outcome: "limit_reached" }
  | LeadWriteRefusal;

export async function addLeadNote(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  body: string
): Promise<AddLeadNoteResult> {
  // The lead's row lock serialises two writers of the same lead, so the count
  // below cannot be passed by two concurrent inserts, and an anonymisation
  // (which takes the same lock) either precedes this note's insert, which then
  // sees `anonymized` and refuses, or follows it and erases it.
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, null);

  if (refused) return refused;

  if (
    (await countLiveLeadNotes(tx, tenantId, leadId)) >= MAX_LIVE_NOTES_PER_LEAD
  ) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
    VALUES (${tenantId}, ${leadId}, ${body}, ${actor})
    RETURNING id, created_at
  `) as { id: string; created_at: Date }[];

  return {
    outcome: "added",
    noteId: rows[0]!.id,
    createdAt: rows[0]!.created_at.toISOString()
  };
}

export type EraseLeadNoteResult =
  | { outcome: "held" }
  | { outcome: "erased" }
  | { outcome: "lead_not_found" }
  | { outcome: "note_not_found" };

/**
 * Erases one note's text and keeps the tombstone. A note that is not this
 * lead's, is unknown, or was already erased is one `note_not_found`.
 */
export async function eraseLeadNote(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  noteId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<EraseLeadNoteResult> {
  const lead = await lockLead(tx, tenantId, leadId);

  if (!lead) return { outcome: "lead_not_found" };

  // The lead row is locked, so the note cannot be erased between these two.
  const live = (await tx`
    SELECT id FROM awcms_crm_lead_notes
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND id = ${noteId}
      AND erased_at IS NULL
  `) as { id: string }[];

  if (live.length === 0) return { outcome: "note_not_found" };
  if (await isLeadErasureHeld(tx, tenantId, legalHoldGuard)) {
    return { outcome: "held" };
  }

  const rows = (await tx`
    UPDATE awcms_crm_lead_notes
    SET body = NULL, erased_at = now(), erased_by = ${actor},
        erase_reason = 'deleted'
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND id = ${noteId}
      AND erased_at IS NULL
    RETURNING id
  `) as { id: string }[];

  return rows.length === 0
    ? { outcome: "note_not_found" }
    : { outcome: "erased" };
}
