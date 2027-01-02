-- Issue #2437 (ADR-0210, section 9). A removed push subscription, a stopped CRM
-- follow-up and a revoked Telegram bot endpoint are forgotten by a restore:
-- notices go out again and a retired callback works again. The ledger of
-- sql/1180 gains four kinds, and `erasures:replay` repeats them.
--
--   push_subscription_removed      target: the subscription row
--   crm_follow_up_stopped          target: the lead, every follow-up task
--   crm_follow_up_reply_stopped    target: the lead, tasks of rules only
--   telegram_bot_endpoint_revoked  target: the endpoint row
--
-- The entry names the row and holds no endpoint, token, key, hash, name or
-- message. Only the stop is recorded, never a new subscription or endpoint. It
-- is written in the transaction of the stop: when it cannot be written, the
-- stop fails.
--
-- A consent withdrawal or a block that stopped a follow-up by itself
-- (`inbound_event`) is not listed: it applies only while the opt-out is in
-- force, and the opt-out is repeated by the kinds of sql/1900.
--
-- One CHECK widened, two unique indexes rebuilt, one function and five
-- triggers on the function of sql/1580. The backfill is sql/2201.

-- No stop may commit between the constraint change and the new triggers.
LOCK TABLE awcms_push_subscriptions, awcms_crm_follow_up_stop_signals,
  awcms_telegram_engagement_endpoints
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
             'telegram_binding_ended',
             'push_subscription_removed', 'crm_follow_up_stopped',
             'crm_follow_up_reply_stopped',
             'telegram_bot_endpoint_revoked')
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
                     'telegram_binding_ended',
                     'push_subscription_removed', 'crm_follow_up_stopped',
                     'crm_follow_up_reply_stopped',
                     'telegram_bot_endpoint_revoked');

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
                 'telegram_binding_ended',
                 'push_subscription_removed', 'crm_follow_up_stopped',
                 'crm_follow_up_reply_stopped',
                 'telegram_bot_endpoint_revoked');

CREATE TRIGGER awcms_push_subscriptions_record_removal
  AFTER UPDATE OF status ON awcms_push_subscriptions
  FOR EACH ROW
  WHEN (NEW.status = 'disabled' AND OLD.status = 'active')
  EXECUTE FUNCTION awcms_record_stopped_processing('push_subscription_removed', 'id');

-- A device that moves to another user ends for the previous one: a restored row
-- would send that user's notices to a browser that is no longer theirs.
CREATE TRIGGER awcms_push_subscriptions_record_transfer
  AFTER UPDATE OF tenant_user_id ON awcms_push_subscriptions
  FOR EACH ROW
  WHEN (NEW.tenant_user_id IS DISTINCT FROM OLD.tenant_user_id)
  EXECUTE FUNCTION awcms_record_stopped_processing('push_subscription_removed', 'id');

-- A reply that arrives before the lead has a task of a rule stops nothing (the
-- task that follows starts a cadence after it), so it must not be listed as a
-- stop: the replay would record one that applies.
CREATE FUNCTION awcms_crm_follow_up_lead_has_rule_task(
  p_tenant_id uuid,
  p_lead_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = p_tenant_id AND lead_id = p_lead_id AND source = 'rule'
  )
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_lead_has_rule_task(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_lead_has_rule_task(uuid, uuid)
  TO awcms_app, awcms_worker;

CREATE TRIGGER awcms_crm_follow_up_stop_signals_record_stop
  AFTER INSERT ON awcms_crm_follow_up_stop_signals
  FOR EACH ROW
  WHEN (NEW.source <> 'inbound_event' AND NEW.kind <> 'reply_received')
  EXECUTE FUNCTION awcms_record_stopped_processing('crm_follow_up_stopped', 'lead_id');

CREATE TRIGGER awcms_crm_follow_up_stop_signals_record_reply
  AFTER INSERT ON awcms_crm_follow_up_stop_signals
  FOR EACH ROW
  WHEN (NEW.kind = 'reply_received'
        AND (NEW.source <> 'inbound_event'
             OR awcms_crm_follow_up_lead_has_rule_task(NEW.tenant_id, NEW.lead_id)))
  EXECUTE FUNCTION awcms_record_stopped_processing('crm_follow_up_reply_stopped', 'lead_id');

-- Revoked by an operator, a rotation or the account: the state is terminal.
CREATE TRIGGER awcms_telegram_engagement_endpoints_record_revocation
  AFTER UPDATE OF state ON awcms_telegram_engagement_endpoints
  FOR EACH ROW
  WHEN (NEW.state = 'revoked' AND OLD.state <> 'revoked')
  EXECUTE FUNCTION awcms_record_stopped_processing('telegram_bot_endpoint_revoked', 'id');
