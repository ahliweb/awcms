-- Issue #2437 (ADR-0210, section 7). An address or a number put on a
-- suppression list after a backup is gone when the backup is restored, and gets
-- mail or messages again. The ledger of sql/1180 gains four kinds for the two
-- lists, and `erasures:replay` puts the entry back.
--
--   email_suppressed_all                no e-mail at all: an operator entry
--                                       that is not an unsubscribe
--   email_suppressed_except_security    an unsubscribe or a provider report
--   whatsapp_suppressed_all             a hard failure
--   whatsapp_suppressed_except_security a stop reply or a manual entry
--
-- The row does not exist in the restored database, so the entry cannot only name
-- it: it also carries the stored recipient hash of that row (keyed, or the
-- unkeyed SHA-256 an e-mail row from before Issue #1663 still has), the row id
-- and the time the row was made. No address, number, masked form or reason. The
-- kind says how far the suppression reaches, so that a replay neither lets
-- through nor blocks more than the entry did. Only the addition is recorded,
-- never a removal from a list. The entry is written in the transaction of the
-- suppression: when it cannot be written, the suppression fails.
--
-- Two CHECKs widened, two unique indexes rebuilt, one function and four
-- triggers. The backfill is sql/1701.

ALTER TABLE awcms_executed_erasures
  DROP CONSTRAINT awcms_executed_erasures_kind_check,
  DROP CONSTRAINT awcms_executed_erasures_hashes_check;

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
             'processing_restriction_applied',
             'email_suppressed_all', 'email_suppressed_except_security',
             'whatsapp_suppressed_all',
             'whatsapp_suppressed_except_security')
  ),
  -- A suppression entry always has exactly one hash. Only an e-mail one may be
  -- the unkeyed form.
  ADD CONSTRAINT awcms_executed_erasures_hashes_check CHECK (
    CASE
      WHEN kind = 'whatsapp_recipient' THEN
        recipient_hashes IS NULL
        OR recipient_hashes ~ '^[^,:]+:[0-9a-f]{64}(,[^,:]+:[0-9a-f]{64})*$'
      WHEN kind IN ('email_suppressed_all',
                    'email_suppressed_except_security') THEN
        recipient_hashes IS NOT NULL
        AND recipient_hashes ~ '^([^,:]+:)?[0-9a-f]{64}$'
      WHEN kind IN ('whatsapp_suppressed_all',
                    'whatsapp_suppressed_except_security') THEN
        recipient_hashes IS NOT NULL
        AND recipient_hashes ~ '^[^,:]+:[0-9a-f]{64}$'
      ELSE recipient_hashes IS NULL
    END
  );

DROP INDEX awcms_executed_erasures_target_key;
DROP INDEX awcms_executed_erasures_repeatable_key;

CREATE UNIQUE INDEX awcms_executed_erasures_target_key
  ON awcms_executed_erasures (tenant_id, kind, target_id)
  WHERE target_id IS NOT NULL
    AND kind NOT IN ('password_changed', 'mfa_changed',
                     'newsletter_unsubscribed', 'newsletter_suppressed',
                     'newsletter_removed', 'whatsapp_consent_withdrawn',
                     'processing_restriction_requested',
                     'processing_restriction_applied',
                     'email_suppressed_all',
                     'email_suppressed_except_security',
                     'whatsapp_suppressed_all',
                     'whatsapp_suppressed_except_security');

CREATE UNIQUE INDEX awcms_executed_erasures_repeatable_key
  ON awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
  WHERE kind IN ('password_changed', 'mfa_changed',
                 'newsletter_unsubscribed', 'newsletter_suppressed',
                 'newsletter_removed', 'whatsapp_consent_withdrawn',
                 'processing_restriction_requested',
                 'processing_restriction_applied',
                 'email_suppressed_all', 'email_suppressed_except_security',
                 'whatsapp_suppressed_all',
                 'whatsapp_suppressed_except_security');

COMMENT ON TABLE awcms_executed_erasures IS
  'Issue #2404 and #2437. One row per executed erasure, final revocation of access, change of a password or second factor, opt-out, suppression or processing restriction: tenant, kind, record id, scope, time, the subject of a data subject request, and for an erased WhatsApp recipient or a suppressed recipient the stored hashes of the number or address. Written only by the five recording functions. Read by deploy/backup/export-erasures.sh.';

-- TG_ARGV[0] is the kind. The time is the one of the row, so that a replay which
-- inserts the row again with its id and time records the same entry.
CREATE OR REPLACE FUNCTION awcms_record_suppression()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true);
  INSERT INTO awcms_executed_erasures
    (tenant_id, kind, target_id, recipient_hashes, executed_at)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, NEW.recipient_hash, NEW.created_at)
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_record_suppression() FROM PUBLIC;
ALTER FUNCTION awcms_record_suppression() OWNER TO awcms_erasure_recorder;

-- A value that is no hash matches no recipient, so there is nothing to repeat.
CREATE TRIGGER awcms_email_suppression_list_record_all
  AFTER INSERT ON awcms_email_suppression_list
  FOR EACH ROW
  WHEN (NEW.source = 'operator' AND NEW.reason <> 'unsubscribed'
        AND NEW.recipient_hash ~ '^([^,:]+:)?[0-9a-f]{64}$')
  EXECUTE FUNCTION awcms_record_suppression('email_suppressed_all');

CREATE TRIGGER awcms_email_suppression_list_record_except_security
  AFTER INSERT ON awcms_email_suppression_list
  FOR EACH ROW
  WHEN ((NEW.source <> 'operator' OR NEW.reason = 'unsubscribed')
        AND NEW.recipient_hash ~ '^([^,:]+:)?[0-9a-f]{64}$')
  EXECUTE FUNCTION awcms_record_suppression('email_suppressed_except_security');

CREATE TRIGGER awcms_whatsapp_suppressions_record_all
  AFTER INSERT ON awcms_whatsapp_suppressions
  FOR EACH ROW
  WHEN (NEW.reason = 'hard_failure'
        AND NEW.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$')
  EXECUTE FUNCTION awcms_record_suppression('whatsapp_suppressed_all');

CREATE TRIGGER awcms_whatsapp_suppressions_record_except_security
  AFTER INSERT ON awcms_whatsapp_suppressions
  FOR EACH ROW
  WHEN (NEW.reason <> 'hard_failure'
        AND NEW.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$')
  EXECUTE FUNCTION awcms_record_suppression('whatsapp_suppressed_except_security');
