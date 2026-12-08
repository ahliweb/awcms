-- `omnichannel_inbox` -- internal staff notes with a CLOSED code and no free
-- text (Issue #1668, ADR-0160 K19.13; owner decision of 6 December 2026: the
-- code list is a fixed PLATFORM list in code).
--
-- ## What a note is, and what it never is
--
-- A note says "a staff member marked this conversation with code X": the code,
-- who, when. There is NO text column, no label, no JSON, no attachment and no
-- reference to a customer: nothing here is about a person beyond the staff
-- stamp, so no free-text retention decision is needed (ADR-0160 Q4).
--
-- ## Why the list is enforced twice, in the database
--
-- `awcms_inbox_notes_code_check` pins the CLOSED LIST (the database itself
-- refuses a code the platform does not know, so a bug or a second writer cannot
-- store anything else). `awcms_inbox_notes_code_shape_check` pins the SHAPE
-- (`^[a-z][a-z0-9_]{2,63}$`) independently, so a careless edit of the list can
-- never admit free text. Adding a code is ONE small migration plus one line in
-- `NOTE_CODES` (src/modules/omnichannel-inbox/domain/inbox-constants.ts):
--
--   ALTER TABLE awcms_inbox_notes DROP CONSTRAINT awcms_inbox_notes_code_check;
--   ALTER TABLE awcms_inbox_notes ADD CONSTRAINT awcms_inbox_notes_code_check
--     CHECK (code IN (...)) NOT VALID;
--   ALTER TABLE awcms_inbox_notes VALIDATE CONSTRAINT awcms_inbox_notes_code_check;
--
-- (NOT VALID then VALIDATE: the ACCESS EXCLUSIVE lock is held only for the
-- catalogue change, the scan runs under SHARE UPDATE EXCLUSIVE.) A pinning test
-- reads the constraint back and holds it equal to `NOTE_CODES`, so the two
-- cannot drift.
--
-- The ledger is append-only for the runtime role (UPDATE and DELETE revoked);
-- a note goes with its conversation when retention purges the conversation
-- (ON DELETE CASCADE, run by the referential trigger, not by awcms_app).
-- Tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY (ADR-0148 I1).

CREATE TABLE IF NOT EXISTS awcms_inbox_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  conversation_id uuid NOT NULL,
  code text NOT NULL,
  -- The staff member; NULL once that identity is severed (subject-data erasure).
  author_tenant_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_inbox_notes_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_inbox_notes_code_shape_check
    CHECK (code ~ '^[a-z][a-z0-9_]{2,63}$'),
  CONSTRAINT awcms_inbox_notes_code_check CHECK (
    code IN (
      'needs_follow_up',
      'waiting_on_customer',
      'waiting_on_internal_team',
      'escalated_to_supervisor',
      'callback_requested',
      'identity_check_needed',
      'duplicate_conversation',
      'suspected_spam',
      'handed_to_other_team',
      'resolved_outside_inbox'
    )
  ),
  CONSTRAINT awcms_inbox_notes_conversation_fk
    FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES awcms_inbox_conversations (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT awcms_inbox_notes_author_fk
    FOREIGN KEY (tenant_id, author_tenant_user_id)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_inbox_notes_conversation_idx
  ON awcms_inbox_notes (tenant_id, conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS awcms_inbox_notes_created_at_idx
  ON awcms_inbox_notes (tenant_id, created_at);

CREATE INDEX IF NOT EXISTS awcms_inbox_notes_author_idx
  ON awcms_inbox_notes (tenant_id, author_tenant_user_id)
  WHERE author_tenant_user_id IS NOT NULL;

COMMENT ON TABLE awcms_inbox_notes IS
  'Issue #1668 / ADR-0160 K19.13 -- append-only internal staff notes on an inbox conversation: a code from a CLOSED platform list (enforced by CHECK), the author and the time. No free text, ever. Removed with its conversation.';

ALTER TABLE awcms_inbox_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_inbox_notes FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_inbox_notes_tenant_isolation
  ON awcms_inbox_notes
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE UPDATE, DELETE, TRUNCATE ON awcms_inbox_notes FROM awcms_app;
REVOKE ALL ON awcms_inbox_notes FROM awcms_worker;
-- The delegated descriptor's dry-run snapshot counts by (tenant, cursor) only.
GRANT SELECT (id, tenant_id, created_at) ON awcms_inbox_notes TO awcms_worker;
