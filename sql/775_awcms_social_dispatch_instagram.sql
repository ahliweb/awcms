-- social_publishing / channel_accounts -- the Instagram Professional connector
-- (Issue #1147, ADR-0157 section 3 and section 6, ADR-0148 capability C3,
-- ADR-0174). Forward-only: sql/570 and sql/661 are applied and are NOT edited;
-- each policy and function below is dropped or replaced under its own name.
--
-- ## One role, widened (the sql/570 precedent), not a third decrypting role
--
-- The Instagram connector publishes with the long-lived Instagram User access
-- token of a connection, so the social dispatcher widens exactly where sql/570
-- says a further connector does: the provider test of the secret view, the
-- credential-rejected function and the value bounds of its WRITES. No new
-- role, no new login, no new grant: `awcms_social_dispatch` keeps its one login
-- and its key ring, `awcms_social_token` and `awcms_worker` are NOT touched, and
-- the account and connection read policies already admit all six social
-- providers (sql/358, sql/373, sql/661).
--
-- ## What changes for `awcms_social_dispatch`
--
--   * `awcms_channel_secrets_social_dispatch_publish` (read): the
--     `provider_access_token` branch admits an `active` grant of `facebook` or
--     `instagram` (was `facebook` alone) used by a `connected` account with a
--     granted `publish` capability. Nothing else widens: no refresh token, no
--     code, no verifier, no other provider (the five other social providers
--     stay invisible until their own connector).
--   * `awcms_social_report_credential_rejected`: also accepts a live Instagram
--     `professional_account`, so a refused token degrades the account the way
--     it degrades a Facebook Page.
--   * The value bounds of the four write policies are re-created with the
--     Instagram error codes (`IG_*`, eighteen of them, from
--     `social-dispatch-vocabulary.ts`) and, for an Instagram job, a post id of
--     the media-id shape `^[1-9][0-9]{0,31}$`. The adapter stores NO post URL
--     (it lists no host), so the URL bound is unchanged and admits only NULL for
--     it: a compromised dispatcher cannot write an Instagram job's URL.
--     `awcms_channel_provider_connections_social_dispatch_providers` already
--     covers the six providers.
--
-- ## What the role still cannot do
--
-- Write `awcms_channel_accounts` or a secret, read a refresh token, or write a
-- post id of another provider's shape for an Instagram job (the policy keys the
-- shape on `provider`, which the role cannot change: it holds no UPDATE on that
-- column). `security:readiness` pins every policy and the function exactly and
-- probes them as the role.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- ---------------------------------------------------------------------------
-- 1. What the dispatcher may READ: the Instagram access token too.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS awcms_channel_secrets_social_dispatch_publish
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_social_dispatch_publish
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_dispatch
  USING (
    (
      purpose = 'provider_access_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        JOIN awcms_channel_accounts a
          ON a.tenant_id = c.tenant_id
         AND a.connection_id = c.id
         AND a.provider = c.provider
        JOIN awcms_channel_account_capabilities k
          ON k.tenant_id = a.tenant_id
         AND k.account_id = a.id
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.access_secret_id = awcms_channel_secrets.id
          AND c.provider IN ('facebook', 'instagram')
          AND c.grant_state = 'active'
          AND a.deleted_at IS NULL
          AND a.status = 'connected'
          AND k.capability = 'publish'
          AND k.state = 'granted'
      )
    )
    OR (
      purpose = 'bot_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_accounts b
        JOIN awcms_channel_accounts ch
          ON ch.tenant_id = b.tenant_id
         AND ch.parent_account_id = b.id
        WHERE b.tenant_id = awcms_channel_secrets.tenant_id
          AND b.secret_id = awcms_channel_secrets.id
          AND b.provider = 'telegram'
          AND b.account_kind = 'bot'
          AND b.auth_mode = 'bot_token'
          AND b.deleted_at IS NULL
          AND b.status = 'connected'
          AND b.publish_authorized
          AND ch.provider = 'telegram'
          AND ch.account_kind = 'channel'
          AND ch.deleted_at IS NULL
          AND ch.status IN ('pending', 'connected', 'degraded')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 2. The credential-rejected report, for an Instagram account too.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_social_report_credential_rejected(
  p_tenant_id uuid,
  p_account_id uuid
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_status text;
BEGIN
  IF p_tenant_id IS NULL OR p_account_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_social_report_credential_rejected: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  SELECT a.status
    INTO v_status
  FROM awcms_channel_accounts AS a
  WHERE a.tenant_id = p_tenant_id
    AND a.id = p_account_id
    AND (
      (a.provider = 'facebook' AND a.account_kind = 'page')
      OR (a.provider = 'instagram' AND a.account_kind = 'professional_account')
      OR (a.provider = 'telegram' AND a.account_kind = 'channel')
    )
    AND a.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_A_PUBLISHER';
  END IF;

  INSERT INTO awcms_channel_account_health
    (tenant_id, account_id, state, reason_code, checked_at)
  VALUES
    (p_tenant_id, p_account_id, 'failing', 'PUBLISH_CREDENTIAL_REJECTED', now())
  ON CONFLICT (tenant_id, account_id) DO UPDATE
  SET state = EXCLUDED.state,
      reason_code = EXCLUDED.reason_code,
      checked_at = EXCLUDED.checked_at,
      updated_at = now();

  IF v_status IS DISTINCT FROM 'connected' THEN
    RETURN 'UNCHANGED';
  END IF;

  UPDATE awcms_channel_accounts
  SET status = 'degraded',
      status_reason = 'PUBLISH_CREDENTIAL_REJECTED',
      updated_at = now(),
      version = version + 1
  WHERE tenant_id = p_tenant_id
    AND id = p_account_id
    AND status = 'connected'
    AND deleted_at IS NULL;

  RETURN 'DEGRADED';
END;
$function$;

COMMENT ON FUNCTION awcms_social_report_credential_rejected(uuid, uuid) IS
  'Issue #1145 credential-path review (HIGH), widened by Issue #1157 and Issue #1147. The social dispatcher reports that the provider refused an account''s credential: for a live Facebook Page, Instagram Professional account or Telegram channel of the transaction tenant, records a failing health row (reason PUBLISH_CREDENTIAL_REJECTED, checked_at now()) and moves a connected account to degraded (same reason, version + 1). Returns DEGRADED, UNCHANGED (not connected) or NOT_A_PUBLISHER. Every written value is fixed by the body. Raises 42501 when the tenant argument is not app.current_tenant_id. Owner awcms_social_credential_report (column privileges only); EXECUTE for awcms_social_dispatch only.';

-- CREATE OR REPLACE keeps owner and ACL; restated so the file reads on its own.
REVOKE ALL ON FUNCTION awcms_social_report_credential_rejected(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_social_report_credential_rejected(uuid, uuid)
  TO awcms_social_dispatch;


-- ---------------------------------------------------------------------------
-- 3. The value bounds of the dispatcher's WRITES, widened for Instagram. Each
--    policy is dropped and re-created under its own name (sql/570 is applied
--    and is NOT edited).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS awcms_social_publish_jobs_social_dispatch_update
  ON awcms_social_publish_jobs;

CREATE POLICY awcms_social_publish_jobs_social_dispatch_update
  ON awcms_social_publish_jobs
  AS RESTRICTIVE
  FOR UPDATE
  TO awcms_social_dispatch
  USING (status IN ('queued', 'retry_wait', 'publishing'))
  WITH CHECK (
    status IN (
      'queued', 'publishing', 'retry_wait', 'published', 'failed',
      'needs_reconciliation'
    )
    AND (
      last_error IS NULL
      OR last_error IN (
        'Published.',
        'No adapter is registered for this provider.',
        'The provider adapter failed unexpectedly.',
        'The provider did not answer in time.',
        'The provider reported a post this adapter cannot identify: the post may exist. An operator must check before it is sent again.',
        'The outcome is unknown: the post may already exist. An operator must check before it is sent again.',
        'The provider was failing; the attempt was not made.',
        'The retry budget is spent.',
        'The account stayed unavailable for too long.',
        'The account must be re-authorised.',
        'The provider refused this content.',
        'The source article is no longer published; nothing was sent.',
        'The media object is no longer available; nothing was sent.',
        'The media object''s rights no longer clear it; nothing was sent.',
        'Whether the source may still be published could not be checked; nothing was sent.',
        'The account cannot publish.',
        'Waiting for the account to be usable.',
        'The attempt did not succeed.'
      )
    )
    AND (
      failure_code IS NULL
      OR failure_code IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED',
            'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER',
            'FB_MEDIA_INVALID', 'FB_MEDIA_REJECTED',
            'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID',
            'FB_UPSTREAM_UNKNOWN', 'FB_VARIANT_UNSUPPORTED',
            'HELD_ACCOUNT_DEGRADED', 'HELD_ACCOUNT_DISABLED',
            'HELD_ACCOUNT_NOT_FOUND', 'HELD_ACCOUNT_PENDING',
            'HELD_ACCOUNT_REVOKED', 'HELD_CAPABILITY_DENIED',
            'HELD_CHANNEL_ACCOUNTS_DISABLED', 'HELD_CONNECTION_EXPIRED',
            'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID',
            'HELD_CREDENTIAL_UNAVAILABLE', 'HELD_NOT_A_PUBLISHER',
            'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'IG_ACCOUNT_ID_INVALID', 'IG_ACCOUNT_MISMATCH',
            'IG_ACCOUNT_NOT_PROFESSIONAL', 'IG_ANSWER_LOST',
            'IG_CONTAINER_NOT_READY', 'IG_INVALID_PARAMETER',
            'IG_MEDIA_INVALID', 'IG_MEDIA_REJECTED',
            'IG_NETWORK_NOT_SENT', 'IG_PERMISSION_DENIED',
            'IG_POLICY_BLOCK', 'IG_RATE_LIMITED', 'IG_REQUEST_REJECTED',
            'IG_RESPONSE_UNREADABLE', 'IG_TEMPORARY_OUTAGE',
            'IG_TOKEN_INVALID', 'IG_UPSTREAM_UNKNOWN',
            'IG_VARIANT_UNSUPPORTED', 'INVALID_POST_ID',
            'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
            'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
            'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT',
            'RATE_LIMITED', 'REJECTED', 'RETRIES_EXHAUSTED',
            'SOURCE_CHECK_UNAVAILABLE', 'SOURCE_RETRACTED',
            'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED',
            'TG_CONTENT_REJECTED', 'TG_MEDIA_INVALID',
            'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL',
            'TG_RIGHTS_OK', 'TG_RIGHTS_RIGHT_MISSING',
            'TG_RIGHTS_TOKEN_REJECTED', 'TG_TOKEN_INVALID',
            'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      external_post_id IS NULL
      OR (
        provider = 'facebook'
        AND external_post_id ~ '^[0-9]{1,32}_[0-9]{1,32}$'
      )
      OR (
        provider = 'instagram'
        AND external_post_id ~ '^[1-9][0-9]{0,31}$'
      )
      OR (
        provider = 'telegram'
        AND external_post_id ~ '^[1-9][0-9]{0,15}$'
      )
    )
    AND (
      external_post_url IS NULL
      OR (
        provider = 'facebook'
        AND external_post_url = 'https://www.facebook.com/' || external_post_id
      )
      OR (
        provider = 'telegram'
        AND external_post_url ~ '^https://t\.me/[A-Za-z][A-Za-z0-9_]{4,31}/[1-9][0-9]{0,15}$'
        AND right(external_post_url, length(external_post_id) + 1)
          = '/' || external_post_id
      )
    )
  );

DROP POLICY IF EXISTS awcms_social_publish_attempts_social_dispatch_insert
  ON awcms_social_publish_attempts;

CREATE POLICY awcms_social_publish_attempts_social_dispatch_insert
  ON awcms_social_publish_attempts
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_dispatch
  WITH CHECK (
    (
      error_code IS NULL
      OR error_code IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED',
            'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER',
            'FB_MEDIA_INVALID', 'FB_MEDIA_REJECTED',
            'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID',
            'FB_UPSTREAM_UNKNOWN', 'FB_VARIANT_UNSUPPORTED',
            'HELD_ACCOUNT_DEGRADED', 'HELD_ACCOUNT_DISABLED',
            'HELD_ACCOUNT_NOT_FOUND', 'HELD_ACCOUNT_PENDING',
            'HELD_ACCOUNT_REVOKED', 'HELD_CAPABILITY_DENIED',
            'HELD_CHANNEL_ACCOUNTS_DISABLED', 'HELD_CONNECTION_EXPIRED',
            'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID',
            'HELD_CREDENTIAL_UNAVAILABLE', 'HELD_NOT_A_PUBLISHER',
            'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'IG_ACCOUNT_ID_INVALID', 'IG_ACCOUNT_MISMATCH',
            'IG_ACCOUNT_NOT_PROFESSIONAL', 'IG_ANSWER_LOST',
            'IG_CONTAINER_NOT_READY', 'IG_INVALID_PARAMETER',
            'IG_MEDIA_INVALID', 'IG_MEDIA_REJECTED',
            'IG_NETWORK_NOT_SENT', 'IG_PERMISSION_DENIED',
            'IG_POLICY_BLOCK', 'IG_RATE_LIMITED', 'IG_REQUEST_REJECTED',
            'IG_RESPONSE_UNREADABLE', 'IG_TEMPORARY_OUTAGE',
            'IG_TOKEN_INVALID', 'IG_UPSTREAM_UNKNOWN',
            'IG_VARIANT_UNSUPPORTED', 'INVALID_POST_ID',
            'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
            'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
            'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT',
            'RATE_LIMITED', 'REJECTED', 'RETRIES_EXHAUSTED',
            'SOURCE_CHECK_UNAVAILABLE', 'SOURCE_RETRACTED',
            'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED',
            'TG_CONTENT_REJECTED', 'TG_MEDIA_INVALID',
            'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL',
            'TG_RIGHTS_OK', 'TG_RIGHTS_RIGHT_MISSING',
            'TG_RIGHTS_TOKEN_REJECTED', 'TG_TOKEN_INVALID',
            'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      error_message IS NULL
      OR error_message IN (
        'Published.',
        'No adapter is registered for this provider.',
        'The provider adapter failed unexpectedly.',
        'The provider did not answer in time.',
        'The provider reported a post this adapter cannot identify: the post may exist. An operator must check before it is sent again.',
        'The outcome is unknown: the post may already exist. An operator must check before it is sent again.',
        'The provider was failing; the attempt was not made.',
        'The retry budget is spent.',
        'The account stayed unavailable for too long.',
        'The account must be re-authorised.',
        'The provider refused this content.',
        'The source article is no longer published; nothing was sent.',
        'The media object is no longer available; nothing was sent.',
        'The media object''s rights no longer clear it; nothing was sent.',
        'Whether the source may still be published could not be checked; nothing was sent.',
        'The account cannot publish.',
        'Waiting for the account to be usable.',
        'The attempt did not succeed.'
      )
    )
  );

DROP POLICY IF EXISTS awcms_audit_events_social_dispatch_insert
  ON awcms_audit_events;

CREATE POLICY awcms_audit_events_social_dispatch_insert
  ON awcms_audit_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_dispatch
  WITH CHECK (
    module_key = 'social_publishing'
    AND (
      (
        action IN (
        'social_publishing.job.published',
        'social_publishing.job.failed',
        'social_publishing.job.outcome_unknown'
        )
        AND resource_type = 'social_publish_job'
      )
      OR (
        action IN (
        'social_publishing.telegram_channel.verified',
        'social_publishing.telegram_channel.verification_failed'
        )
        AND resource_type = 'channel_account'
      )
    )
    AND resource_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND severity IN ('info', 'warning')
    AND actor_tenant_user_id IS NULL
    AND actor_tenant_id IS NULL
    AND delegated_grant_id IS NULL
    AND (
      correlation_id IS NULL
      OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    AND message IN (
      'A social publish job lost its lease while in flight; its outcome is unknown and it waits for an operator.',
      'A social publish job failed because its account cannot publish.',
      'A social publish job was accepted by the provider.',
      'A social publish job''s outcome is unknown; it waits for an operator and will not be retried automatically.',
      'A social publish job was stopped before sending: its source can no longer be published.',
      'A social publish job failed.',
      'A Telegram channel was verified: its bot is an administrator that may post.',
      'A Telegram channel could not be verified: its bot may not post to it.'
    )
    AND jsonb_typeof(attributes) = 'object'
    AND (
      attributes - ARRAY[
        'publicationId', 'accountId', 'provider', 'attemptNo', 'code',
        'failureCode', 'accountDegraded'
      ]
    ) = '{}'::jsonb
    AND (
      NOT attributes ? 'publicationId'
      OR (attributes ->> 'publicationId')
        ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    AND (
      NOT attributes ? 'accountId'
      OR (attributes ->> 'accountId')
        ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    AND (
      NOT attributes ? 'provider'
      OR (attributes ->> 'provider') IN (
        'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin',
        'telegram'
      )
    )
    AND (
      NOT attributes ? 'attemptNo'
      OR (
        jsonb_typeof(attributes -> 'attemptNo') = 'number'
        AND (attributes ->> 'attemptNo') ~ '^[0-9]{1,4}$'
      )
    )
    AND (
      NOT attributes ? 'code'
      OR (attributes ->> 'code') IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED',
            'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER',
            'FB_MEDIA_INVALID', 'FB_MEDIA_REJECTED',
            'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID',
            'FB_UPSTREAM_UNKNOWN', 'FB_VARIANT_UNSUPPORTED',
            'HELD_ACCOUNT_DEGRADED', 'HELD_ACCOUNT_DISABLED',
            'HELD_ACCOUNT_NOT_FOUND', 'HELD_ACCOUNT_PENDING',
            'HELD_ACCOUNT_REVOKED', 'HELD_CAPABILITY_DENIED',
            'HELD_CHANNEL_ACCOUNTS_DISABLED', 'HELD_CONNECTION_EXPIRED',
            'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID',
            'HELD_CREDENTIAL_UNAVAILABLE', 'HELD_NOT_A_PUBLISHER',
            'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'IG_ACCOUNT_ID_INVALID', 'IG_ACCOUNT_MISMATCH',
            'IG_ACCOUNT_NOT_PROFESSIONAL', 'IG_ANSWER_LOST',
            'IG_CONTAINER_NOT_READY', 'IG_INVALID_PARAMETER',
            'IG_MEDIA_INVALID', 'IG_MEDIA_REJECTED',
            'IG_NETWORK_NOT_SENT', 'IG_PERMISSION_DENIED',
            'IG_POLICY_BLOCK', 'IG_RATE_LIMITED', 'IG_REQUEST_REJECTED',
            'IG_RESPONSE_UNREADABLE', 'IG_TEMPORARY_OUTAGE',
            'IG_TOKEN_INVALID', 'IG_UPSTREAM_UNKNOWN',
            'IG_VARIANT_UNSUPPORTED', 'INVALID_POST_ID',
            'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
            'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
            'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT',
            'RATE_LIMITED', 'REJECTED', 'RETRIES_EXHAUSTED',
            'SOURCE_CHECK_UNAVAILABLE', 'SOURCE_RETRACTED',
            'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED',
            'TG_CONTENT_REJECTED', 'TG_MEDIA_INVALID',
            'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL',
            'TG_RIGHTS_OK', 'TG_RIGHTS_RIGHT_MISSING',
            'TG_RIGHTS_TOKEN_REJECTED', 'TG_TOKEN_INVALID',
            'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      NOT attributes ? 'failureCode'
      OR (attributes ->> 'failureCode') IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED',
            'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER',
            'FB_MEDIA_INVALID', 'FB_MEDIA_REJECTED',
            'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID',
            'FB_UPSTREAM_UNKNOWN', 'FB_VARIANT_UNSUPPORTED',
            'HELD_ACCOUNT_DEGRADED', 'HELD_ACCOUNT_DISABLED',
            'HELD_ACCOUNT_NOT_FOUND', 'HELD_ACCOUNT_PENDING',
            'HELD_ACCOUNT_REVOKED', 'HELD_CAPABILITY_DENIED',
            'HELD_CHANNEL_ACCOUNTS_DISABLED', 'HELD_CONNECTION_EXPIRED',
            'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID',
            'HELD_CREDENTIAL_UNAVAILABLE', 'HELD_NOT_A_PUBLISHER',
            'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'IG_ACCOUNT_ID_INVALID', 'IG_ACCOUNT_MISMATCH',
            'IG_ACCOUNT_NOT_PROFESSIONAL', 'IG_ANSWER_LOST',
            'IG_CONTAINER_NOT_READY', 'IG_INVALID_PARAMETER',
            'IG_MEDIA_INVALID', 'IG_MEDIA_REJECTED',
            'IG_NETWORK_NOT_SENT', 'IG_PERMISSION_DENIED',
            'IG_POLICY_BLOCK', 'IG_RATE_LIMITED', 'IG_REQUEST_REJECTED',
            'IG_RESPONSE_UNREADABLE', 'IG_TEMPORARY_OUTAGE',
            'IG_TOKEN_INVALID', 'IG_UPSTREAM_UNKNOWN',
            'IG_VARIANT_UNSUPPORTED', 'INVALID_POST_ID',
            'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
            'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
            'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT',
            'RATE_LIMITED', 'REJECTED', 'RETRIES_EXHAUSTED',
            'SOURCE_CHECK_UNAVAILABLE', 'SOURCE_RETRACTED',
            'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED',
            'TG_CONTENT_REJECTED', 'TG_MEDIA_INVALID',
            'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL',
            'TG_RIGHTS_OK', 'TG_RIGHTS_RIGHT_MISSING',
            'TG_RIGHTS_TOKEN_REJECTED', 'TG_TOKEN_INVALID',
            'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      NOT attributes ? 'accountDegraded'
      OR jsonb_typeof(attributes -> 'accountDegraded') = 'boolean'
    )
  );

DROP POLICY IF EXISTS awcms_domain_events_social_dispatch_insert
  ON awcms_domain_events;

CREATE POLICY awcms_domain_events_social_dispatch_insert
  ON awcms_domain_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_dispatch
  WITH CHECK (
    producer_module = 'social_publishing'
    AND event_type IN (
      'awcms.social_publishing.job.published',
      'awcms.social_publishing.job.failed'
    )
    AND event_version = '1.0'
    AND aggregate_type = 'social_publish_job'
    AND aggregate_version IS NULL
    AND order_key = 'social_publish_job:' || aggregate_id::text
    AND (
      correlation_id IS NULL
      OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    AND causation_id IS NULL
    AND schema_ref IS NULL
    AND actor_tenant_user_id IS NULL
    AND actor_profile_id IS NULL
    AND jsonb_typeof(payload) = 'object'
    AND (
      payload - ARRAY[
        'jobId', 'publicationId', 'accountId', 'provider', 'attemptNo',
        'failureCode'
      ]
    ) = '{}'::jsonb
    AND (payload ->> 'jobId') = aggregate_id::text
    AND (payload ->> 'publicationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND (payload ->> 'accountId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND (payload ->> 'provider') IN (
        'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin',
        'telegram'
    )
    AND jsonb_typeof(payload -> 'attemptNo') = 'number'
    AND (payload ->> 'attemptNo') ~ '^[0-9]{1,4}$'
    AND (
      (
        event_type = 'awcms.social_publishing.job.published'
        AND NOT payload ? 'failureCode'
      )
      OR (
        event_type = 'awcms.social_publishing.job.failed'
        AND (payload ->> 'failureCode') IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED',
            'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER',
            'FB_MEDIA_INVALID', 'FB_MEDIA_REJECTED',
            'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID',
            'FB_UPSTREAM_UNKNOWN', 'FB_VARIANT_UNSUPPORTED',
            'HELD_ACCOUNT_DEGRADED', 'HELD_ACCOUNT_DISABLED',
            'HELD_ACCOUNT_NOT_FOUND', 'HELD_ACCOUNT_PENDING',
            'HELD_ACCOUNT_REVOKED', 'HELD_CAPABILITY_DENIED',
            'HELD_CHANNEL_ACCOUNTS_DISABLED', 'HELD_CONNECTION_EXPIRED',
            'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID',
            'HELD_CREDENTIAL_UNAVAILABLE', 'HELD_NOT_A_PUBLISHER',
            'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'IG_ACCOUNT_ID_INVALID', 'IG_ACCOUNT_MISMATCH',
            'IG_ACCOUNT_NOT_PROFESSIONAL', 'IG_ANSWER_LOST',
            'IG_CONTAINER_NOT_READY', 'IG_INVALID_PARAMETER',
            'IG_MEDIA_INVALID', 'IG_MEDIA_REJECTED',
            'IG_NETWORK_NOT_SENT', 'IG_PERMISSION_DENIED',
            'IG_POLICY_BLOCK', 'IG_RATE_LIMITED', 'IG_REQUEST_REJECTED',
            'IG_RESPONSE_UNREADABLE', 'IG_TEMPORARY_OUTAGE',
            'IG_TOKEN_INVALID', 'IG_UPSTREAM_UNKNOWN',
            'IG_VARIANT_UNSUPPORTED', 'INVALID_POST_ID',
            'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
            'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
            'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT',
            'RATE_LIMITED', 'REJECTED', 'RETRIES_EXHAUSTED',
            'SOURCE_CHECK_UNAVAILABLE', 'SOURCE_RETRACTED',
            'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED',
            'TG_CONTENT_REJECTED', 'TG_MEDIA_INVALID',
            'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL',
            'TG_RIGHTS_OK', 'TG_RIGHTS_RIGHT_MISSING',
            'TG_RIGHTS_TOKEN_REJECTED', 'TG_TOKEN_INVALID',
            'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
      )
      )
    )
  );
