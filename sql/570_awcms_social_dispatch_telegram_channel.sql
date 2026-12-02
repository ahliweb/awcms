-- social_publishing / channel_accounts -- the Telegram channel connector
-- (Issue #1157, ADR-0157 section 3 and section 6, ADR-0152 E3 and TG9, ADR-0148
-- capability C3). Forward-only; sql/358, sql/373, sql/386, sql/426 and sql/427
-- are applied and are NOT edited: each policy and function below is dropped or
-- replaced under its own name.
--
-- ## One role, widened (the sql/427 precedent), not a second role
--
-- A Telegram channel is posted to with the bot token of its authorising bot, so
-- the social dispatcher must be able to decrypt a BOT token at delivery
-- whatever else is decided. A second role and job for Telegram alone would
-- hand bot tokens to a SECOND decrypting process; instead the existing
-- `awcms_social_dispatch` (its own login, the key ring granted to that job
-- alone, `assertConnectedAsSocialDispatchRole`) widens, in the way sql/427 says
-- a second connector does: the provider test, the secret view and the value
-- bounds are widened HERE, reviewed with the adapter, and pinned by
-- `security:readiness`. `awcms_worker`, `awcms_telegram_engagement_dispatch`
-- and `awcms_social_token` are NOT touched: nothing they can read widens.
--
-- ## What the role may read, exactly
--
--   * the accounts of the six social providers AND `telegram` (a bot and a
--     channel; `secret_id` is an id, never a value), plus `updated_at` (the
--     verification queue order);
--   * of `awcms_channel_secrets`, besides the Facebook access token of sql/427,
--     ONLY a `bot_token` that is the own credential of a LIVE, `connected`
--     Telegram bot that is the parent of a live Telegram channel in
--     `pending`, `connected` or `degraded` (never a revoked or disabled
--     channel, never a bot that is not connected, never another purpose).
--     `pending` and `degraded` are admitted because the rights check is how a
--     channel becomes `connected`, so it cannot wait for that; the credential
--     adapter additionally refuses every status but `connected` on the publish
--     path and requires a granted `publish` capability there.
--
-- The bot token of a bot used for conversations is therefore ALSO readable by
-- this job while that bot authorises a publishing channel. That is the
-- residual risk of ADR-0157 section 6, stated for a second token kind: a
-- compromised `social-publishing:dispatch` can decrypt the bot tokens of every
-- tenant's publishing bots. The mitigation a tenant controls is to use a bot
-- of its own for channel posts.
--
-- ## What the role may write (value bounds, the sql/427 L1 rule)
--
-- Free text stays closed: the job columns, the attempt ledger, the audit rows
-- and the two events are bounded to the vocabulary of
-- `social-dispatch-vocabulary.ts`, now with the Telegram error codes, the
-- Telegram provider key, the message-id shape of a Telegram post
-- (`^[1-9][0-9]{0,15}$`), the post URL of a PUBLIC channel only
-- (`https://t.me/<username>/<message id>`, the id being the job's own), and two
-- audit actions about a channel account (`social_publishing.telegram_channel.
-- verified` and `.verification_failed`, resource type `channel_account`).
--
-- ## The rights verification (ADR-0152 E3): ONE fixed-body definer function
--
-- `awcms_social_report_telegram_channel_check(tenant, account, verdict)`. The
-- dispatcher asks Telegram (`getChat`, `getChatMember`) OUTSIDE any
-- transaction and states one closed verdict; the function decides every value
-- written, exactly like sql/426 and sql/436:
--
--   * health row: `ok`/`failing`, reason `TG_RIGHTS_<verdict>` (none for OK),
--     `checked_at = now()`;
--   * `OK` moves a `pending` or `degraded` channel to `connected` (`version +
--     1`) and records the verified rights as the `publish` capability
--     (`scope_list_hash` evidence, the verification time); a capability an
--     administrator set to `denied` is never overwritten;
--   * any other verdict moves a `connected` channel to `degraded` with the
--     reason; a `pending` or `degraded` one only moves to the back of the
--     queue (`updated_at`), `version` untouched;
--   * only a live Telegram channel whose parent bot is `connected`, of the
--     transaction tenant, else `NOT_A_CHANNEL`.
--
-- The owner is `awcms_social_credential_report` (sql/426: NOLOGIN, memberless,
-- column privileges only), whose grants widen below by exactly what the body
-- reads and writes. `awcms_social_report_credential_rejected` (sql/426) is
-- replaced so that a Telegram channel whose delivery-time rights check failed
-- is degraded the way a Facebook Page whose token was refused is; its body is
-- otherwise unchanged. Every function is pinned (body, owner, search_path,
-- volatility, EXECUTE list) and probed by `security:readiness`.
--
-- What this does NOT do (stated): the channel's `(provider, external id)` claim
-- stays on the `registration` basis (ADR-0170). A rights check proves this
-- tenant's bot may post, not that no other tenant registered the same channel
-- first, and a channel may be spelled `@name` or `-100...`; moving channels to
-- the `verification` basis needs `getChat`'s canonical id stored first and is a
-- follow-up decision.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- ---------------------------------------------------------------------------
-- 1. What the dispatcher may READ: Telegram accounts, and the bot token of a
--    bot that authorises a live channel.
-- ---------------------------------------------------------------------------
GRANT SELECT (updated_at) ON awcms_channel_accounts TO awcms_social_dispatch;

DROP POLICY IF EXISTS awcms_channel_accounts_social_dispatch_providers
  ON awcms_channel_accounts;

CREATE POLICY awcms_channel_accounts_social_dispatch_providers
  ON awcms_channel_accounts
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_dispatch
  USING (
    provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin',
      'telegram'
    )
  );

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
          AND c.provider = 'facebook'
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
          AND ch.provider = 'telegram'
          AND ch.account_kind = 'channel'
          AND ch.deleted_at IS NULL
          AND ch.status IN ('pending', 'connected', 'degraded')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 2. The two writes of the Telegram channel rights verification: ONE
--    fixed-body definer function, and the credential-rejected report widened
--    to a Telegram channel.
-- ---------------------------------------------------------------------------
-- `awcms_social_credential_report` (sql/426) gains exactly what the new body
-- reads and writes, and nothing the old one did not already hold on health.
GRANT SELECT (parent_account_id, connected_at)
  ON awcms_channel_accounts TO awcms_social_credential_report;
GRANT UPDATE (connected_at)
  ON awcms_channel_accounts TO awcms_social_credential_report;

-- ON CONFLICT DO UPDATE reads the conflict columns, `state` (its WHERE) and
-- every EXCLUDED column.
GRANT SELECT (
  tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
  matrix_version, verified_at
) ON awcms_channel_account_capabilities TO awcms_social_credential_report;
GRANT INSERT (
  tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
  matrix_version, verified_at
) ON awcms_channel_account_capabilities TO awcms_social_credential_report;
GRANT UPDATE (
  state, evidence_kind, evidence_ref, matrix_version, verified_at, updated_at
) ON awcms_channel_account_capabilities TO awcms_social_credential_report;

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
  'Issue #1145 credential-path review (HIGH), widened by Issue #1157. The social dispatcher reports that the provider refused an account''s credential: for a live Facebook Page or Telegram channel of the transaction tenant, records a failing health row (reason PUBLISH_CREDENTIAL_REJECTED, checked_at now()) and moves a connected account to degraded (same reason, version + 1). Returns DEGRADED, UNCHANGED (not connected) or NOT_A_PUBLISHER. Every written value is fixed by the body. Raises 42501 when the tenant argument is not app.current_tenant_id. Owner awcms_social_credential_report (column privileges only); EXECUTE for awcms_social_dispatch only.';

-- CREATE OR REPLACE keeps owner and ACL; restated so the file reads on its own.
REVOKE ALL ON FUNCTION awcms_social_report_credential_rejected(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_social_report_credential_rejected(uuid, uuid)
  TO awcms_social_dispatch;

CREATE OR REPLACE FUNCTION awcms_social_report_telegram_channel_check(
  p_tenant_id uuid,
  p_account_id uuid,
  p_verdict text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_status text;
  v_parent_status text;
  v_result text;
  v_reason text;
BEGIN
  IF p_tenant_id IS NULL OR p_account_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_verdict IS NULL
     OR p_verdict NOT IN (
       'OK', 'NOT_ADMIN', 'RIGHT_MISSING', 'CHAT_UNREACHABLE',
       'NOT_A_CHANNEL', 'TOKEN_REJECTED', 'ID_MISMATCH'
     ) THEN
    RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: unknown verdict'
      USING ERRCODE = '22023';
  END IF;

  SELECT a.status, b.status
    INTO v_status, v_parent_status
  FROM awcms_channel_accounts AS a
  LEFT JOIN awcms_channel_accounts AS b
    ON b.tenant_id = a.tenant_id
   AND b.id = a.parent_account_id
   AND b.provider = 'telegram'
   AND b.account_kind = 'bot'
   AND b.deleted_at IS NULL
  WHERE a.tenant_id = p_tenant_id
    AND a.id = p_account_id
    AND a.provider = 'telegram'
    AND a.account_kind = 'channel'
    AND a.deleted_at IS NULL
  FOR UPDATE OF a;

  -- Unknown, another tenant's, another kind, or a channel whose authorising bot
  -- is not live and `connected`: one answer, nothing written.
  IF NOT FOUND OR v_parent_status IS DISTINCT FROM 'connected' THEN
    RETURN 'NOT_A_CHANNEL';
  END IF;

  v_reason := CASE
    WHEN p_verdict = 'OK' THEN NULL
    ELSE 'TG_RIGHTS_' || p_verdict
  END;

  INSERT INTO awcms_channel_account_health
    (tenant_id, account_id, state, reason_code, checked_at)
  VALUES
    (p_tenant_id, p_account_id,
     CASE WHEN p_verdict = 'OK' THEN 'ok' ELSE 'failing' END,
     v_reason, now())
  ON CONFLICT (tenant_id, account_id) DO UPDATE
  SET state = EXCLUDED.state,
      reason_code = EXCLUDED.reason_code,
      checked_at = EXCLUDED.checked_at,
      updated_at = now();

  IF p_verdict = 'OK' THEN
    IF v_status IN ('pending', 'degraded') THEN
      UPDATE awcms_channel_accounts
      SET status = 'connected',
          status_reason = NULL,
          connected_at = COALESCE(connected_at, now()),
          updated_at = now(),
          version = version + 1
      WHERE tenant_id = p_tenant_id
        AND id = p_account_id
        AND status IN ('pending', 'degraded')
        AND deleted_at IS NULL;

      -- The verified rights ARE the publish evidence (ADR-0152: stored as the
      -- capability grant with its evidence time). A row an administrator set to
      -- `denied` (or left pending approval) is the tenant's decision and is
      -- never overwritten; an absent or already granted row is (re)written.
      -- `matrix_version` is PROVIDER_MATRIX_VERSION (a test holds them equal).
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES
        (p_tenant_id, p_account_id, 'publish', 'granted', 'scope_list_hash',
         'sha256:' || encode(
           sha256(convert_to('telegram_channel_rights:administrator:can_post_messages', 'UTF8')),
           'hex'),
         1, now())
      ON CONFLICT (tenant_id, account_id, capability) DO UPDATE
      SET evidence_kind = EXCLUDED.evidence_kind,
          evidence_ref = EXCLUDED.evidence_ref,
          matrix_version = EXCLUDED.matrix_version,
          verified_at = EXCLUDED.verified_at,
          updated_at = now()
      WHERE awcms_channel_account_capabilities.state = 'granted';

      v_result := 'CONNECTED';
    ELSIF v_status = 'connected' THEN
      v_result := 'UNCHANGED';
    ELSE
      v_result := 'INACTIVE';
    END IF;
  ELSIF v_status = 'connected' THEN
    UPDATE awcms_channel_accounts
    SET status = 'degraded',
        status_reason = v_reason,
        updated_at = now(),
        version = version + 1
    WHERE tenant_id = p_tenant_id
      AND id = p_account_id
      AND status = 'connected'
      AND deleted_at IS NULL;

    v_result := 'DEGRADED';
  ELSE
    IF v_status IN ('pending', 'degraded') THEN
      -- No transition, but the channel moves to the back of the verification
      -- queue (`updated_at` is its order), so a failing channel does not starve
      -- the others. `version` is untouched: the role cannot walk it up.
      UPDATE awcms_channel_accounts
      SET updated_at = now()
      WHERE tenant_id = p_tenant_id
        AND id = p_account_id
        AND status IN ('pending', 'degraded')
        AND deleted_at IS NULL;
    END IF;

    v_result := 'UNCHANGED';
  END IF;

  RETURN v_result;
END;
$function$;

COMMENT ON FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text) IS
  'Issue #1157 / ADR-0152 E3. Records the verdict of a Telegram bot-rights check (OK, NOT_ADMIN, RIGHT_MISSING, CHAT_UNREACHABLE, NOT_A_CHANNEL, TOKEN_REJECTED, ID_MISMATCH) for a live Telegram channel of the transaction tenant whose authorising bot is connected: the health row (ok/failing, reason TG_RIGHTS_<verdict>, checked_at now()) and, on a real transition, the account status (pending/degraded -> connected with a granted publish capability whose evidence is the verified rights; connected -> degraded with the reason; version + 1). A publish capability an administrator set to denied is never overwritten. Returns CONNECTED, UNCHANGED, DEGRADED, INACTIVE or NOT_A_CHANNEL. Every written value is fixed by the body. Raises 42501 when the tenant argument is not app.current_tenant_id and 22023 for another verdict. Owner awcms_social_credential_report (column privileges only); EXECUTE for awcms_social_dispatch only.';

REVOKE ALL ON FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text)
  TO awcms_social_dispatch;
ALTER FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text)
  OWNER TO awcms_social_credential_report;

-- ---------------------------------------------------------------------------
-- 3. The value bounds of the dispatcher's WRITES, widened for Telegram. Each
--    policy is dropped and re-created under its own name (sql/427 is applied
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
            'ACCOUNT_CONNECTION_EXPIRED', 'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER', 'FB_MEDIA_INVALID',
            'FB_MEDIA_REJECTED', 'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID', 'FB_UPSTREAM_UNKNOWN',
            'FB_VARIANT_UNSUPPORTED', 'HELD_ACCOUNT_DEGRADED',
            'HELD_ACCOUNT_DISABLED', 'HELD_ACCOUNT_NOT_FOUND',
            'HELD_ACCOUNT_PENDING', 'HELD_ACCOUNT_REVOKED',
            'HELD_CAPABILITY_DENIED', 'HELD_CHANNEL_ACCOUNTS_DISABLED',
            'HELD_CONNECTION_EXPIRED', 'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID', 'HELD_CREDENTIAL_UNAVAILABLE',
            'HELD_NOT_A_PUBLISHER', 'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'INVALID_POST_ID', 'LEASE_EXPIRED_UNKNOWN',
            'MEDIA_RIGHTS_REVOKED', 'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH',
            'OUTCOME_UNKNOWN', 'PROVIDER_ADAPTER_UNAVAILABLE',
            'PROVIDER_TIMEOUT', 'RATE_LIMITED', 'REJECTED',
            'RETRIES_EXHAUSTED', 'SOURCE_CHECK_UNAVAILABLE',
            'SOURCE_RETRACTED', 'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED', 'TG_CONTENT_REJECTED',
            'TG_MEDIA_INVALID', 'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL', 'TG_RIGHTS_OK',
            'TG_RIGHTS_RIGHT_MISSING', 'TG_RIGHTS_TOKEN_REJECTED',
            'TG_TOKEN_INVALID', 'TG_UPSTREAM_UNKNOWN',
            'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      external_post_id IS NULL
      OR (
        provider = 'facebook'
        AND external_post_id ~ '^[0-9]{1,32}_[0-9]{1,32}$'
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
          'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED', 'ACCOUNT_CONNECTION_EXPIRED',
          'ACCOUNT_CONNECTION_NOT_ACTIVE',
          'ACCOUNT_CONTAINER_BINDING_INVALID',
          'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
          'ACCOUNT_NOT_A_WHATSAPP_SENDER',
          'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
          'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
          'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
          'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
          'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER', 'FB_MEDIA_INVALID',
          'FB_MEDIA_REJECTED', 'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
          'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
          'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
          'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID', 'FB_UPSTREAM_UNKNOWN',
          'FB_VARIANT_UNSUPPORTED', 'HELD_ACCOUNT_DEGRADED',
          'HELD_ACCOUNT_DISABLED', 'HELD_ACCOUNT_NOT_FOUND',
          'HELD_ACCOUNT_PENDING', 'HELD_ACCOUNT_REVOKED',
          'HELD_CAPABILITY_DENIED', 'HELD_CHANNEL_ACCOUNTS_DISABLED',
          'HELD_CONNECTION_EXPIRED', 'HELD_CONNECTION_NOT_ACTIVE',
          'HELD_CONTAINER_BINDING_INVALID', 'HELD_CREDENTIAL_UNAVAILABLE',
          'HELD_NOT_A_PUBLISHER', 'HELD_NOT_A_WHATSAPP_SENDER',
          'HELD_PROVIDER_ADAPTER_DISABLED',
          'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
          'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
          'INVALID_POST_ID', 'LEASE_EXPIRED_UNKNOWN', 'MEDIA_RIGHTS_REVOKED',
          'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH', 'OUTCOME_UNKNOWN',
          'PROVIDER_ADAPTER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'RATE_LIMITED',
          'REJECTED', 'RETRIES_EXHAUSTED', 'SOURCE_CHECK_UNAVAILABLE',
          'SOURCE_RETRACTED', 'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
          'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED', 'TG_CONTENT_REJECTED',
          'TG_MEDIA_INVALID', 'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
          'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED', 'TG_RESPONSE_UNREADABLE',
          'TG_RIGHTS_CHAT_UNREACHABLE', 'TG_RIGHTS_CHECK_UNAVAILABLE',
          'TG_RIGHTS_ID_MISMATCH', 'TG_RIGHTS_NOT_ADMIN',
          'TG_RIGHTS_NOT_A_CHANNEL', 'TG_RIGHTS_OK',
          'TG_RIGHTS_RIGHT_MISSING', 'TG_RIGHTS_TOKEN_REJECTED',
          'TG_TOKEN_INVALID', 'TG_UPSTREAM_UNKNOWN', 'TG_VARIANT_UNSUPPORTED'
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
            'ACCOUNT_CONNECTION_EXPIRED', 'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER', 'FB_MEDIA_INVALID',
            'FB_MEDIA_REJECTED', 'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID', 'FB_UPSTREAM_UNKNOWN',
            'FB_VARIANT_UNSUPPORTED', 'HELD_ACCOUNT_DEGRADED',
            'HELD_ACCOUNT_DISABLED', 'HELD_ACCOUNT_NOT_FOUND',
            'HELD_ACCOUNT_PENDING', 'HELD_ACCOUNT_REVOKED',
            'HELD_CAPABILITY_DENIED', 'HELD_CHANNEL_ACCOUNTS_DISABLED',
            'HELD_CONNECTION_EXPIRED', 'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID', 'HELD_CREDENTIAL_UNAVAILABLE',
            'HELD_NOT_A_PUBLISHER', 'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'INVALID_POST_ID', 'LEASE_EXPIRED_UNKNOWN',
            'MEDIA_RIGHTS_REVOKED', 'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH',
            'OUTCOME_UNKNOWN', 'PROVIDER_ADAPTER_UNAVAILABLE',
            'PROVIDER_TIMEOUT', 'RATE_LIMITED', 'REJECTED',
            'RETRIES_EXHAUSTED', 'SOURCE_CHECK_UNAVAILABLE',
            'SOURCE_RETRACTED', 'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED', 'TG_CONTENT_REJECTED',
            'TG_MEDIA_INVALID', 'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL', 'TG_RIGHTS_OK',
            'TG_RIGHTS_RIGHT_MISSING', 'TG_RIGHTS_TOKEN_REJECTED',
            'TG_TOKEN_INVALID', 'TG_UPSTREAM_UNKNOWN',
            'TG_VARIANT_UNSUPPORTED'
      )
    )
    AND (
      NOT attributes ? 'failureCode'
      OR (attributes ->> 'failureCode') IN (
            'ACCOUNT_ACCOUNT_DEGRADED', 'ACCOUNT_ACCOUNT_DISABLED',
            'ACCOUNT_ACCOUNT_NOT_FOUND', 'ACCOUNT_ACCOUNT_PENDING',
            'ACCOUNT_ACCOUNT_REVOKED', 'ACCOUNT_CAPABILITY_DENIED',
            'ACCOUNT_CHANNEL_ACCOUNTS_DISABLED',
            'ACCOUNT_CONNECTION_EXPIRED', 'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER', 'FB_MEDIA_INVALID',
            'FB_MEDIA_REJECTED', 'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID', 'FB_UPSTREAM_UNKNOWN',
            'FB_VARIANT_UNSUPPORTED', 'HELD_ACCOUNT_DEGRADED',
            'HELD_ACCOUNT_DISABLED', 'HELD_ACCOUNT_NOT_FOUND',
            'HELD_ACCOUNT_PENDING', 'HELD_ACCOUNT_REVOKED',
            'HELD_CAPABILITY_DENIED', 'HELD_CHANNEL_ACCOUNTS_DISABLED',
            'HELD_CONNECTION_EXPIRED', 'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID', 'HELD_CREDENTIAL_UNAVAILABLE',
            'HELD_NOT_A_PUBLISHER', 'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'INVALID_POST_ID', 'LEASE_EXPIRED_UNKNOWN',
            'MEDIA_RIGHTS_REVOKED', 'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH',
            'OUTCOME_UNKNOWN', 'PROVIDER_ADAPTER_UNAVAILABLE',
            'PROVIDER_TIMEOUT', 'RATE_LIMITED', 'REJECTED',
            'RETRIES_EXHAUSTED', 'SOURCE_CHECK_UNAVAILABLE',
            'SOURCE_RETRACTED', 'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED', 'TG_CONTENT_REJECTED',
            'TG_MEDIA_INVALID', 'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL', 'TG_RIGHTS_OK',
            'TG_RIGHTS_RIGHT_MISSING', 'TG_RIGHTS_TOKEN_REJECTED',
            'TG_TOKEN_INVALID', 'TG_UPSTREAM_UNKNOWN',
            'TG_VARIANT_UNSUPPORTED'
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
            'ACCOUNT_CONNECTION_EXPIRED', 'ACCOUNT_CONNECTION_NOT_ACTIVE',
            'ACCOUNT_CONTAINER_BINDING_INVALID',
            'ACCOUNT_CREDENTIAL_UNAVAILABLE', 'ACCOUNT_NOT_A_PUBLISHER',
            'ACCOUNT_NOT_A_WHATSAPP_SENDER',
            'ACCOUNT_PROVIDER_ADAPTER_DISABLED',
            'ACCOUNT_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'ACCOUNT_SECRET_STORE_UNAVAILABLE', 'ADAPTER_ERROR',
            'CIRCUIT_OPEN', 'CREDENTIAL_UNAVAILABLE', 'FB_ANSWER_LOST',
            'FB_DUPLICATE_POST', 'FB_INVALID_PARAMETER', 'FB_MEDIA_INVALID',
            'FB_MEDIA_REJECTED', 'FB_NETWORK_NOT_SENT', 'FB_PAGE_ID_INVALID',
            'FB_PERMISSION_DENIED', 'FB_POLICY_BLOCK', 'FB_RATE_LIMITED',
            'FB_REQUEST_REJECTED', 'FB_RESPONSE_UNREADABLE',
            'FB_TEMPORARY_OUTAGE', 'FB_TOKEN_INVALID', 'FB_UPSTREAM_UNKNOWN',
            'FB_VARIANT_UNSUPPORTED', 'HELD_ACCOUNT_DEGRADED',
            'HELD_ACCOUNT_DISABLED', 'HELD_ACCOUNT_NOT_FOUND',
            'HELD_ACCOUNT_PENDING', 'HELD_ACCOUNT_REVOKED',
            'HELD_CAPABILITY_DENIED', 'HELD_CHANNEL_ACCOUNTS_DISABLED',
            'HELD_CONNECTION_EXPIRED', 'HELD_CONNECTION_NOT_ACTIVE',
            'HELD_CONTAINER_BINDING_INVALID', 'HELD_CREDENTIAL_UNAVAILABLE',
            'HELD_NOT_A_PUBLISHER', 'HELD_NOT_A_WHATSAPP_SENDER',
            'HELD_PROVIDER_ADAPTER_DISABLED',
            'HELD_RISK_ACKNOWLEDGEMENT_REQUIRED',
            'HELD_SECRET_STORE_UNAVAILABLE', 'HOLD_EXHAUSTED',
            'INVALID_POST_ID', 'LEASE_EXPIRED_UNKNOWN',
            'MEDIA_RIGHTS_REVOKED', 'MEDIA_UNAVAILABLE', 'NEEDS_REAUTH',
            'OUTCOME_UNKNOWN', 'PROVIDER_ADAPTER_UNAVAILABLE',
            'PROVIDER_TIMEOUT', 'RATE_LIMITED', 'REJECTED',
            'RETRIES_EXHAUSTED', 'SOURCE_CHECK_UNAVAILABLE',
            'SOURCE_RETRACTED', 'TG_ADMIN_RIGHTS_MISSING', 'TG_ANSWER_LOST',
            'TG_CHAT_ID_INVALID', 'TG_CHAT_MIGRATED', 'TG_CONTENT_REJECTED',
            'TG_MEDIA_INVALID', 'TG_MEDIA_REJECTED', 'TG_NETWORK_NOT_SENT',
            'TG_RATE_LIMITED', 'TG_REQUEST_REJECTED',
            'TG_RESPONSE_UNREADABLE', 'TG_RIGHTS_CHAT_UNREACHABLE',
            'TG_RIGHTS_CHECK_UNAVAILABLE', 'TG_RIGHTS_ID_MISMATCH',
            'TG_RIGHTS_NOT_ADMIN', 'TG_RIGHTS_NOT_A_CHANNEL', 'TG_RIGHTS_OK',
            'TG_RIGHTS_RIGHT_MISSING', 'TG_RIGHTS_TOKEN_REJECTED',
            'TG_TOKEN_INVALID', 'TG_UPSTREAM_UNKNOWN',
            'TG_VARIANT_UNSUPPORTED'
        )
      )
    )
  );
