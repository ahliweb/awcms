-- Issue #2404. A ledger of executed erasures, so the list of them can be kept
-- beside the database backups and repeated after a restore.
--
-- One row says THAT one record was erased: tenant, kind, id, scope, time, and
-- for a data subject request the tenant user it was about. A request made after
-- a backup does not exist in the restored database, so the request id alone
-- would name nobody. No name, contact, reason or decider. The rows are written by triggers on the
-- tables that hold each state, so a route, a job and a SQL function are all
-- covered. A trigger runs in the erasing transaction: when the entry cannot be
-- written, the erasure fails with it. An erasure with no entry would come back
-- after a restore with nothing to say so.
--
-- A WhatsApp recipient erased by number has no record and no id. The module
-- writes its entry itself, with the keyed hashes of the number under EVERY key
-- in the ring (`keyId:hex`, comma-joined), so that a row restored under an
-- older key is still found by equality after the ring was rotated. No number is
-- stored.
--
-- Additive: one table, one role, two functions and five triggers on existing
-- tables. No existing row is changed. The backfill is sql/1181, apart, so that
-- this file holds the locks of the five tables only for the triggers.

CREATE TABLE IF NOT EXISTS awcms_executed_erasures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  kind text NOT NULL,
  target_id uuid,
  scope text,
  subject_tenant_user_id uuid,
  recipient_hashes text,
  executed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_executed_erasures_kind_check CHECK (
    kind IN ('subject_request', 'crm_lead', 'form_submission',
             'telegram_contact', 'crm_lead_note', 'whatsapp_recipient')
  ),
  CONSTRAINT awcms_executed_erasures_target_check
    CHECK ((kind = 'whatsapp_recipient') = (target_id IS NULL)),
  CONSTRAINT awcms_executed_erasures_hashes_check CHECK (
    recipient_hashes IS NULL
    OR (kind = 'whatsapp_recipient' AND recipient_hashes ~ '^[^,:]+:[0-9a-f]{64}(,[^,:]+:[0-9a-f]{64})*$')
  ),
  CONSTRAINT awcms_executed_erasures_scope_check
    CHECK ((kind = 'subject_request') = (scope IS NOT NULL)),
  CONSTRAINT awcms_executed_erasures_subject_check
    CHECK ((kind = 'subject_request') = (subject_tenant_user_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_executed_erasures_target_key
  ON awcms_executed_erasures (tenant_id, kind, target_id)
  WHERE target_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_executed_erasures_tenant_executed_idx
  ON awcms_executed_erasures (tenant_id, executed_at);

-- The subject-data export reads the ledger by subject (the sql/145 pattern).
CREATE INDEX IF NOT EXISTS awcms_executed_erasures_tenant_subject_idx
  ON awcms_executed_erasures (tenant_id, subject_tenant_user_id)
  WHERE subject_tenant_user_id IS NOT NULL;

ALTER TABLE awcms_executed_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_executed_erasures FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_executed_erasures_tenant_isolation
  ON awcms_executed_erasures
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- Append-only: the runtime roles cannot write an entry, change one or remove
-- one. The worker removes entries past their retention.
REVOKE ALL ON awcms_executed_erasures FROM awcms_app, awcms_worker;
GRANT SELECT ON awcms_executed_erasures TO awcms_app;
GRANT SELECT, DELETE ON awcms_executed_erasures TO awcms_worker;

COMMENT ON TABLE awcms_executed_erasures IS
  'Issue #2404. One row per executed erasure: tenant, kind, record id, scope, time, the subject of a data subject request, and for a WhatsApp recipient the keyed hashes of the number. Written only by the two recording functions. Read by deploy/backup/export-erasures.sh.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_erasure_recorder'
  ) THEN
    CREATE ROLE awcms_erasure_recorder
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- A role of this name may predate this file (roles are cluster-wide).
ALTER ROLE awcms_erasure_recorder
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_erasure_recorder;
GRANT INSERT ON awcms_executed_erasures TO awcms_erasure_recorder;

-- TG_ARGV[0] is the kind. The entry is written under the tenant of the row that
-- changed, which the writer of that row was already allowed to change, so the
-- table needs no policy beyond tenant isolation. The context is put back.
CREATE OR REPLACE FUNCTION awcms_record_executed_erasure()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_scope text;
  v_subject uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  IF TG_ARGV[0] = 'subject_request' THEN
    v_scope := NEW.scope;
    v_subject := NEW.subject_tenant_user_id;
  END IF;

  PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true);
  INSERT INTO awcms_executed_erasures
    (tenant_id, kind, target_id, scope, subject_tenant_user_id)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, v_scope, v_subject)
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_record_executed_erasure() FROM PUBLIC;
ALTER FUNCTION awcms_record_executed_erasure() OWNER TO awcms_erasure_recorder;

CREATE TRIGGER awcms_subject_requests_record_erasure
  AFTER INSERT OR UPDATE OF status ON awcms_subject_requests
  FOR EACH ROW
  WHEN (NEW.request_type = 'erasure' AND NEW.status = 'completed')
  EXECUTE FUNCTION awcms_record_executed_erasure('subject_request');

CREATE TRIGGER awcms_crm_leads_record_erasure
  AFTER UPDATE OF status ON awcms_crm_leads
  FOR EACH ROW
  WHEN (NEW.status = 'anonymized' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_executed_erasure('crm_lead');

CREATE TRIGGER awcms_engagement_submissions_record_erasure
  AFTER UPDATE OF status ON awcms_engagement_submissions
  FOR EACH ROW
  WHEN (NEW.status = 'withdrawn' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_executed_erasure('form_submission');

CREATE TRIGGER awcms_telegram_engagement_contacts_record_erasure
  AFTER UPDATE OF state ON awcms_telegram_engagement_contacts
  FOR EACH ROW
  WHEN (NEW.state = 'ended' AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION awcms_record_executed_erasure('telegram_contact');

-- A note a staff member erased by hand. The other reasons are written by the
-- erasure or the retention of the lead, which is listed or repeats by itself.
CREATE TRIGGER awcms_crm_lead_notes_record_erasure
  AFTER UPDATE OF erased_at ON awcms_crm_lead_notes
  FOR EACH ROW
  WHEN (NEW.erase_reason = 'deleted' AND OLD.erased_at IS NULL)
  EXECUTE FUNCTION awcms_record_executed_erasure('crm_lead_note');

-- The one erasure with no state row: the module calls this in the erasing
-- transaction, as `awcms_app`. What that role can append with it is exactly:
-- rows of kind `whatsapp_recipient`, for the transaction's own tenant, with any
-- text of the `keyId:hex` list form, stamped now, in any number. The function
-- cannot tell that an erasure happened. A row can make an operator, or a later
-- replay, erase the rows that carry one of those hashes; it can change no other
-- kind, tenant or row.
CREATE OR REPLACE FUNCTION awcms_record_erased_whatsapp_recipient(
  p_tenant_id uuid,
  p_recipient_hashes text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM
       nullif(current_setting('app.current_tenant_id', true), '')::uuid
     OR p_recipient_hashes IS NULL THEN
    RAISE EXCEPTION 'an erased recipient is recorded only for the transaction tenant, with its hashes'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO awcms_executed_erasures (tenant_id, kind, recipient_hashes)
  VALUES (p_tenant_id, 'whatsapp_recipient', p_recipient_hashes);
END;
$function$;

REVOKE ALL ON FUNCTION awcms_record_erased_whatsapp_recipient(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_record_erased_whatsapp_recipient(uuid, text)
  TO awcms_app;
ALTER FUNCTION awcms_record_erased_whatsapp_recipient(uuid, text)
  OWNER TO awcms_erasure_recorder;
