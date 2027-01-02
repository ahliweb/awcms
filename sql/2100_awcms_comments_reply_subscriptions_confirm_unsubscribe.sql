-- =============================================================================
-- Confirm and unsubscribe for comment reply subscriptions (Issue #2592).
--
-- A subscription now starts unconfirmed with a link that expires, is confirmed
-- by that link, and can be ended by a second link. An ended row keeps its hash,
-- so the public form cannot start mail to the same address for the same target
-- again; it keeps no address.
--
-- Rows stored before were never confirmed and their unsubscribe token was never
-- given to anybody, so they cannot be confirmed or ended. Owner decision on
-- Issue #2592: delete them. TRUNCATE, not DELETE: the table has FORCE RLS, and a
-- DELETE by the owner without a tenant context matches no row.
--
-- Ledger (ADR-0210): an ended subscription is recorded, so that
-- `erasures:replay` ends it again after a restore. Nothing to backfill: there
-- was no way to end one before this file.
-- =============================================================================

TRUNCATE awcms_comments_reply_subscriptions;

ALTER TABLE awcms_comments_reply_subscriptions
  ADD COLUMN IF NOT EXISTS confirmation_token_hash text,
  ADD COLUMN IF NOT EXISTS confirmation_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz,
  -- The mail queue row of the latest confirmation mail, to cancel it by id when
  -- the subscription ends. No foreign key: the queue purge removes the row.
  ADD COLUMN IF NOT EXISTS confirmation_mail_id uuid,
  -- The unsubscribe hashes of earlier mails: asking again after an expired link
  -- makes new tokens, and the older mail must still unsubscribe.
  ADD COLUMN IF NOT EXISTS previous_unsubscribe_token_hashes text[]
    NOT NULL DEFAULT '{}';

ALTER TABLE awcms_comments_reply_subscriptions
  DROP CONSTRAINT IF EXISTS awcms_comments_reply_subscriptions_confirmation_check;
ALTER TABLE awcms_comments_reply_subscriptions
  ADD CONSTRAINT awcms_comments_reply_subscriptions_confirmation_check CHECK (
    (confirmation_token_hash IS NULL) = (confirmation_expires_at IS NULL)
  );

-- An ended row is not confirmed, has no open or older link and holds no address.
ALTER TABLE awcms_comments_reply_subscriptions
  DROP CONSTRAINT IF EXISTS awcms_comments_reply_subscriptions_ended_check;
ALTER TABLE awcms_comments_reply_subscriptions
  ADD CONSTRAINT awcms_comments_reply_subscriptions_ended_check CHECK (
    ended_at IS NULL OR (
      NOT confirmed
      AND confirmation_token_hash IS NULL
      AND subscriber_email_encrypted = 'unresolvable'
      AND previous_unsubscribe_token_hashes = '{}'
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS awcms_comments_reply_subscriptions_confirm_key
  ON awcms_comments_reply_subscriptions (tenant_id, confirmation_token_hash)
  WHERE confirmation_token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS awcms_comments_reply_subscriptions_unsubscribe_key
  ON awcms_comments_reply_subscriptions (tenant_id, unsubscribe_token_hash);

-- No index on the older hashes: a GIN index is not used under FORCE RLS,
-- because array containment is not leakproof. The lookup asks for the current
-- hash first (the unique index above) and reads the tenant's rows on a miss.

-- The retention job skips an ended row, so it reads the column.
GRANT SELECT (ended_at) ON awcms_comments_reply_subscriptions TO awcms_worker;

LOCK TABLE awcms_executed_erasures IN ACCESS EXCLUSIVE MODE;

ALTER TABLE awcms_executed_erasures
  DROP CONSTRAINT IF EXISTS awcms_executed_erasures_kind_check;

ALTER TABLE awcms_executed_erasures
  ADD CONSTRAINT awcms_executed_erasures_kind_check CHECK (kind IN (
    'subject_request',
    'crm_lead',
    'form_submission',
    'telegram_contact',
    'crm_lead_note',
    'whatsapp_recipient',
    'access_policy_revoked',
    'scope_assignment_revoked',
    'machine_credential_revoked',
    'delegated_grant_revoked',
    'password_changed',
    'mfa_changed',
    'newsletter_unsubscribed',
    'newsletter_suppressed',
    'newsletter_removed',
    'whatsapp_consent_withdrawn',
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
    'comment_reply_unsubscribed'
  ));

DROP INDEX IF EXISTS awcms_executed_erasures_target_key;
DROP INDEX IF EXISTS awcms_executed_erasures_repeatable_key;

-- A stop happens again, so its time is part of the key.
CREATE UNIQUE INDEX awcms_executed_erasures_target_key
  ON awcms_executed_erasures (tenant_id, kind, target_id)
  WHERE kind NOT IN (
    'password_changed', 'mfa_changed', 'newsletter_unsubscribed',
    'newsletter_suppressed', 'newsletter_removed', 'whatsapp_consent_withdrawn',
    'processing_restriction_requested', 'processing_restriction_applied',
    'email_suppressed_all', 'email_suppressed_except_security',
    'whatsapp_suppressed_all', 'whatsapp_suppressed_except_security',
    'telegram_support_consent_withdrawn',
    'telegram_transactional_consent_withdrawn',
    'telegram_marketing_consent_withdrawn', 'telegram_binding_ended',
    'comment_reply_unsubscribed'
  );

CREATE UNIQUE INDEX awcms_executed_erasures_repeatable_key
  ON awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
  WHERE kind IN (
    'password_changed', 'mfa_changed', 'newsletter_unsubscribed',
    'newsletter_suppressed', 'newsletter_removed', 'whatsapp_consent_withdrawn',
    'processing_restriction_requested', 'processing_restriction_applied',
    'email_suppressed_all', 'email_suppressed_except_security',
    'whatsapp_suppressed_all', 'whatsapp_suppressed_except_security',
    'telegram_support_consent_withdrawn',
    'telegram_transactional_consent_withdrawn',
    'telegram_marketing_consent_withdrawn', 'telegram_binding_ended',
    'comment_reply_unsubscribed'
  );

CREATE TRIGGER awcms_comments_reply_subscriptions_record_end
  AFTER UPDATE OF ended_at ON awcms_comments_reply_subscriptions
  FOR EACH ROW
  WHEN (NEW.ended_at IS NOT NULL AND OLD.ended_at IS NULL)
  EXECUTE FUNCTION awcms_record_stopped_processing('comment_reply_unsubscribed', 'id');
