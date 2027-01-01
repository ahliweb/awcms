-- Issue #2437 (ADR-0210). An opt-out or a processing restriction recorded after a
-- backup is gone when the backup is restored: messages go out and processing
-- resumes. The ledger of sql/1180 gains six kinds for them, and
-- `erasures:replay` repeats them.
--
--   newsletter_unsubscribed           target: the subscriber row
--   newsletter_removed                target: the subscriber row, deleted or
--                                     emptied. The replay removes it again
--   newsletter_suppressed             target: the subscriber row
--   whatsapp_consent_withdrawn        target: the consent row
--   processing_restriction_requested  target: the profile
--   processing_restriction_applied    target: the profile
--
-- Only the stop is recorded, never its reversal. A stop can be taken back and
-- made again, so the time is part of the key, as for a credential change. The
-- entry holds no address, number, note or reason. It is written in the same
-- transaction as the stop: when it cannot be written, the stop fails.
--
-- One CHECK widened, two unique indexes rebuilt, one function and seven triggers.
-- The backfill is sql/1581, apart, so that this file holds the locks of the
-- three tables only for the triggers.

ALTER TABLE awcms_executed_erasures
  DROP CONSTRAINT awcms_executed_erasures_kind_check;

ALTER TABLE awcms_executed_erasures
  ADD CONSTRAINT awcms_executed_erasures_kind_check CHECK (
    kind IN ('subject_request', 'crm_lead', 'form_submission',
             'telegram_contact', 'crm_lead_note', 'whatsapp_recipient',
             'access_policy_revoked', 'scope_assignment_revoked',
             'machine_credential_revoked', 'delegated_grant_revoked',
             'password_changed', 'mfa_changed',
             'newsletter_unsubscribed', 'newsletter_suppressed',
             'newsletter_removed', 'whatsapp_consent_withdrawn',
             'processing_restriction_requested',
             'processing_restriction_applied')
  );

DROP INDEX awcms_executed_erasures_target_key;
DROP INDEX awcms_executed_erasures_credential_change_key;

CREATE UNIQUE INDEX awcms_executed_erasures_target_key
  ON awcms_executed_erasures (tenant_id, kind, target_id)
  WHERE target_id IS NOT NULL
    AND kind NOT IN ('password_changed', 'mfa_changed',
                     'newsletter_unsubscribed', 'newsletter_suppressed',
                     'newsletter_removed', 'whatsapp_consent_withdrawn',
                     'processing_restriction_requested',
                     'processing_restriction_applied');

CREATE UNIQUE INDEX awcms_executed_erasures_repeatable_key
  ON awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
  WHERE kind IN ('password_changed', 'mfa_changed',
                 'newsletter_unsubscribed', 'newsletter_suppressed',
                 'newsletter_removed', 'whatsapp_consent_withdrawn',
                 'processing_restriction_requested',
                 'processing_restriction_applied');

COMMENT ON TABLE awcms_executed_erasures IS
  'Issue #2404 and #2437. One row per executed erasure, final revocation of access, change of a password or second factor, opt-out or processing restriction: tenant, kind, record id, scope, time, the subject of a data subject request, and for a WhatsApp recipient the keyed hashes of the number. Written only by the four recording functions. Read by deploy/backup/export-erasures.sh.';

-- TG_ARGV[0] is the kind, TG_ARGV[1] the column that names the target. The entry
-- is written under the tenant of the row that changed, as in sql/1180.
CREATE OR REPLACE FUNCTION awcms_record_stopped_processing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_row jsonb;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := to_jsonb(OLD);
  ELSE
    v_row := to_jsonb(NEW);
  END IF;

  PERFORM set_config('app.current_tenant_id', v_row ->> 'tenant_id', true);
  INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id)
  VALUES ((v_row ->> 'tenant_id')::uuid, TG_ARGV[0], (v_row ->> TG_ARGV[1])::uuid)
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_record_stopped_processing() FROM PUBLIC;
ALTER FUNCTION awcms_record_stopped_processing() OWNER TO awcms_erasure_recorder;

CREATE TRIGGER awcms_newsletter_subscribers_record_unsubscribe
  AFTER UPDATE OF status ON awcms_newsletter_subscribers
  FOR EACH ROW
  WHEN (NEW.status = 'unsubscribed' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_unsubscribed', 'id');

CREATE TRIGGER awcms_newsletter_subscribers_record_suppression
  AFTER UPDATE OF status ON awcms_newsletter_subscribers
  FOR EACH ROW
  WHEN (NEW.status = 'suppressed' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_suppressed', 'id');

-- A removed subscriber comes back with a restore. A `pending`, `active` or
-- `unsubscribed` row is deleted, a `suppressed` one is emptied. The purge by age
-- deletes rows too, so a replay removes those again, also where the restored
-- copy of a row is not yet old enough to be purged.
CREATE TRIGGER awcms_newsletter_subscribers_record_removal
  AFTER DELETE ON awcms_newsletter_subscribers
  FOR EACH ROW
  EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_removed', 'id');

CREATE TRIGGER awcms_newsletter_subscribers_record_emptying
  AFTER UPDATE OF email_normalized ON awcms_newsletter_subscribers
  FOR EACH ROW
  WHEN (NEW.email_normalized IS NULL AND OLD.email_normalized IS NOT NULL)
  EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_removed', 'id');

CREATE TRIGGER awcms_whatsapp_consents_record_withdrawal
  AFTER UPDATE OF status ON awcms_whatsapp_consents
  FOR EACH ROW
  WHEN (NEW.status = 'withdrawn' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_stopped_processing('whatsapp_consent_withdrawn', 'id');

CREATE TRIGGER awcms_processing_restrictions_record_request
  AFTER INSERT ON awcms_processing_restrictions
  FOR EACH ROW
  EXECUTE FUNCTION awcms_record_stopped_processing('processing_restriction_requested', 'profile_id');

CREATE TRIGGER awcms_processing_restrictions_record_application
  AFTER UPDATE OF status ON awcms_processing_restrictions
  FOR EACH ROW
  WHEN (NEW.status = 'applied' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_stopped_processing('processing_restriction_applied', 'profile_id');
