-- Issue #2437 (ADR-0210, section 8). A Telegram opt-out or an unlinked staff
-- chat recorded after a backup is gone when the backup is restored, and gets
-- messages again. The ledger of sql/1180 gains four kinds, and
-- `erasures:replay` repeats them.
--
--   telegram_support_consent_withdrawn        target: the customer contact
--   telegram_transactional_consent_withdrawn  target: the customer contact
--   telegram_marketing_consent_withdrawn      target: the customer contact
--   telegram_binding_ended                    target: the staff chat binding
--
-- The contact or binding existed when the backup was made, or there is nothing
-- to send to in the restored database. So the entry names the row and holds no
-- chat id, user id, hash, name or message. The purpose is part of the kind.
-- Only the stop is recorded, never an opt-in or a new link. The entry is written
-- in the transaction of the stop: when it cannot be written, the stop fails.
--
-- One CHECK widened, two unique indexes rebuilt, four triggers on the function
-- of sql/1580. The backfill is sql/1901.

-- No stop may commit between the constraint change and the new triggers.
LOCK TABLE awcms_telegram_engagement_consents, awcms_telegram_bindings
  IN SHARE ROW EXCLUSIVE MODE;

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
             'processing_restriction_applied',
             'email_suppressed_all', 'email_suppressed_except_security',
             'whatsapp_suppressed_all',
             'whatsapp_suppressed_except_security',
             'telegram_support_consent_withdrawn',
             'telegram_transactional_consent_withdrawn',
             'telegram_marketing_consent_withdrawn',
             'telegram_binding_ended')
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
                     'whatsapp_suppressed_except_security',
                     'telegram_support_consent_withdrawn',
                     'telegram_transactional_consent_withdrawn',
                     'telegram_marketing_consent_withdrawn',
                     'telegram_binding_ended');

CREATE UNIQUE INDEX awcms_executed_erasures_repeatable_key
  ON awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
  WHERE kind IN ('password_changed', 'mfa_changed',
                 'newsletter_unsubscribed', 'newsletter_suppressed',
                 'newsletter_removed', 'whatsapp_consent_withdrawn',
                 'processing_restriction_requested',
                 'processing_restriction_applied',
                 'email_suppressed_all', 'email_suppressed_except_security',
                 'whatsapp_suppressed_all',
                 'whatsapp_suppressed_except_security',
                 'telegram_support_consent_withdrawn',
                 'telegram_transactional_consent_withdrawn',
                 'telegram_marketing_consent_withdrawn',
                 'telegram_binding_ended');

CREATE TRIGGER awcms_telegram_engagement_consents_record_support_withdrawal
  AFTER INSERT ON awcms_telegram_engagement_consents
  FOR EACH ROW
  WHEN (NEW.action = 'opt_out' AND NEW.purpose = 'support')
  EXECUTE FUNCTION awcms_record_stopped_processing('telegram_support_consent_withdrawn', 'contact_id');

CREATE TRIGGER awcms_telegram_engagement_consents_record_transactional
  AFTER INSERT ON awcms_telegram_engagement_consents
  FOR EACH ROW
  WHEN (NEW.action = 'opt_out' AND NEW.purpose = 'transactional')
  EXECUTE FUNCTION awcms_record_stopped_processing('telegram_transactional_consent_withdrawn', 'contact_id');

CREATE TRIGGER awcms_telegram_engagement_consents_record_marketing
  AFTER INSERT ON awcms_telegram_engagement_consents
  FOR EACH ROW
  WHEN (NEW.action = 'opt_out' AND NEW.purpose = 'marketing')
  EXECUTE FUNCTION awcms_record_stopped_processing('telegram_marketing_consent_withdrawn', 'contact_id');

-- Every way a live binding ends: `/stop`, a person or administrator unlinking,
-- Telegram answering 403, a rejected or replaced link.
CREATE TRIGGER awcms_telegram_bindings_record_end
  AFTER UPDATE OF status ON awcms_telegram_bindings
  FOR EACH ROW
  WHEN (NEW.status IN ('revoked', 'suspended')
        AND OLD.status IN ('pending_confirmation', 'active'))
  EXECUTE FUNCTION awcms_record_stopped_processing('telegram_binding_ended', 'id');
