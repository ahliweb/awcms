-- crm_leads -- staff notes on a lead (Issue #1677, ADR-0153 section 7).
--
-- ## What a note is
--
-- A note is FREE TEXT a staff member wrote about a prospect, so it can carry
-- personal data. The owner decided on 6 December 2026 (recorded on #1677):
-- free text is allowed with a bounded length; it is erased when the lead is
-- anonymised; its retention is the lead's (ADR-0153 O4, the retention sweep of
-- the lead tables); and it NEVER appears in an event, an audit row or a log.
--
-- ## The body is the only personal column, and it can only go away
--
-- `body` is NULL exactly when the note is erased (`erased_at` is set): either a
-- staff member deleted it (`erase_reason = 'deleted'`) or the lead was
-- anonymised (`'lead_anonymized'`). The row stays as a tombstone (who wrote it
-- and when, who erased it and why) so the history of acts is intact; the text
-- does not. There is no restore: an erased text is gone.
--
-- The runtime role (`awcms_app`) has `UPDATE` on the table, so the trigger below
-- is what narrows it: it refuses every change except the single transition
-- "live note -> erased note" (body to NULL, the erasure stamp set, nothing else
-- touched), and refuses `DELETE` for every role, the owner included (a trigger,
-- unlike a REVOKE, binds the owner). A grant says which columns, never which
-- values, so the values are guarded here.
--
-- ## RLS / GRANT
--
-- Tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY with the standard policy and
-- a composite `(tenant_id, lead_id)` foreign key, so a note can never point at
-- another tenant's lead. `awcms_app` may not DELETE or TRUNCATE; `awcms_worker`
-- holds nothing (no job reads or writes notes).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE TABLE IF NOT EXISTS awcms_crm_lead_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  lead_id uuid NOT NULL,
  -- Free text; NULL once erased (deleted by staff, or the lead was anonymised).
  body text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The author. A staff identity is severed by anonymising the identity row
  -- (ADR-0094), not by writing here, so nothing ever updates this column.
  created_by uuid,
  erased_at timestamptz,
  erased_by uuid,
  erase_reason text,
  CONSTRAINT awcms_crm_lead_notes_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_lead_notes_lead_fk
    FOREIGN KEY (tenant_id, lead_id)
    REFERENCES awcms_crm_leads (tenant_id, id),
  CONSTRAINT awcms_crm_lead_notes_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_notes_erased_by_fk
    FOREIGN KEY (tenant_id, erased_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_notes_body_check
    CHECK (body IS NULL OR (btrim(body) <> '' AND char_length(body) <= 2000)),
  CONSTRAINT awcms_crm_lead_notes_erased_check
    CHECK ((body IS NULL) = (erased_at IS NOT NULL)),
  CONSTRAINT awcms_crm_lead_notes_erase_reason_check
    CHECK (
      (erased_at IS NULL AND erase_reason IS NULL AND erased_by IS NULL)
      OR (erased_at IS NOT NULL AND erase_reason IN ('deleted', 'lead_anonymized'))
    )
);

-- The lead's notes, newest first (the list), and the composite foreign key's index.
CREATE INDEX IF NOT EXISTS awcms_crm_lead_notes_lead_idx
  ON awcms_crm_lead_notes (tenant_id, lead_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS awcms_crm_lead_notes_created_by_idx
  ON awcms_crm_lead_notes (tenant_id, created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_crm_lead_notes_erased_by_idx
  ON awcms_crm_lead_notes (tenant_id, erased_by)
  WHERE erased_by IS NOT NULL;

CREATE OR REPLACE FUNCTION awcms_crm_lead_notes_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'awcms_crm_lead_notes rows are never removed: erase the text instead'
      USING ERRCODE = '23514';
  END IF;

  -- The ONE change a note allows: a live note becomes an erased one. Everything
  -- else (the text, the author, the lead, the time) is fixed for good, and an
  -- erased note stays erased.
  IF OLD.erased_at IS NULL
     AND NEW.erased_at IS NOT NULL
     AND NEW.body IS NULL
     AND NEW.id = OLD.id
     AND NEW.tenant_id = OLD.tenant_id
     AND NEW.lead_id = OLD.lead_id
     AND NEW.created_at = OLD.created_at
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'awcms_crm_lead_notes: a note can only change from live to erased (the text is removed), never be edited'
    USING ERRCODE = '23514';
END;
$function$;

CREATE TRIGGER awcms_crm_lead_notes_guard
  BEFORE UPDATE OR DELETE ON awcms_crm_lead_notes
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_lead_notes_guard();

COMMENT ON TABLE awcms_crm_lead_notes IS
  'Issue #1677 -- free-text staff notes on a lead. Bounded length; the body is erased (row kept as a tombstone) when staff delete the note or the lead is anonymised; never copied to an event, audit row or log. A trigger allows only live -> erased and refuses DELETE for every role.';

ALTER TABLE awcms_crm_lead_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_notes FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_lead_notes_tenant_isolation
  ON awcms_crm_lead_notes
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_lead_notes FROM awcms_app;
REVOKE ALL ON awcms_crm_lead_notes FROM awcms_worker;
