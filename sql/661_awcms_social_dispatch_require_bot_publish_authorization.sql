-- social_publishing / channel_accounts -- the dispatcher's row policies and the
-- Telegram rights-verification function now REQUIRE the "may publish" marker of
-- the bot (Issue #1712, owner decision of 2 December 2026 on ADR-0180, option
-- (b) of audit LOW-2; sql/660 adds the marker). Forward-only: sql/570 is applied
-- and is NOT edited; each policy and the function below is dropped or replaced
-- under its own name.
--
-- ## What changes for `awcms_social_dispatch`
--
--   * `awcms_channel_secrets_social_dispatch_publish` (read): the `bot_token`
--     branch gains `AND b.publish_authorized`. A bot that no person authorised
--     to publish keeps its token invisible to the dispatcher, whatever channel
--     points at it and whatever its status. This is the acceptance of #1712: the
--     token of a conversation bot is not reachable through the publishing role.
--   * `awcms_channel_accounts_social_dispatch_providers` (read): a Telegram
--     BOT row is visible only while it carries the marker, and only the two
--     Telegram kinds that exist (`bot`, `channel`) are visible at all. The role
--     therefore cannot even resolve an unauthorised bot as the parent of a
--     channel: the lender is "not found" and the channel is unusable, fail
--     closed, before any credential is read.
--
-- ## The role cannot widen its own view by writing
--
-- The dispatcher holds NO UPDATE on `awcms_channel_accounts` (sql/426 revoked
-- it) and the owner of the definer functions, `awcms_social_credential_report`,
-- holds UPDATE on `status`, `status_reason`, `updated_at`, `version` and
-- `connected_at` only: neither can write `publish_authorized`. The grant matrices
-- are pinned exactly by `security:readiness`, and its probe attempts the write
-- AS each role and requires `42501`. The marker is written only by the
-- application role through `PUT /api/v1/channel-accounts/accounts/{id}/
-- publish-authorization`.
--
-- ## `awcms_social_report_telegram_channel_check`
--
-- Replaced (CREATE OR REPLACE keeps its owner and EXECUTE list): the channel's
-- parent bot must also carry the marker, else `NOT_A_CHANNEL` and nothing is
-- written. Otherwise a compromised dispatcher could still turn a channel of an
-- unauthorised bot `connected` by stating `OK`. The body is otherwise sql/570's.

DROP POLICY IF EXISTS awcms_channel_accounts_social_dispatch_providers
  ON awcms_channel_accounts;

CREATE POLICY awcms_channel_accounts_social_dispatch_providers
  ON awcms_channel_accounts
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_dispatch
  USING (
    provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
    )
    OR (provider = 'telegram' AND account_kind = 'channel')
    OR (
      provider = 'telegram'
      AND account_kind = 'bot'
      AND publish_authorized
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
          AND b.publish_authorized
          AND ch.provider = 'telegram'
          AND ch.account_kind = 'channel'
          AND ch.deleted_at IS NULL
          AND ch.status IN ('pending', 'connected', 'degraded')
      )
    )
  );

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
   AND b.publish_authorized
  WHERE a.tenant_id = p_tenant_id
    AND a.id = p_account_id
    AND a.provider = 'telegram'
    AND a.account_kind = 'channel'
    AND a.deleted_at IS NULL
  FOR UPDATE OF a;

  -- Unknown, another tenant's, another kind, or a channel whose authorising bot
  -- is not live, `connected` and authorised to publish (Issue #1712): one
  -- answer, nothing written.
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
  'Issue #1157 / ADR-0152 E3, tightened by Issue #1712. Records the verdict of a Telegram bot-rights check (OK, NOT_ADMIN, RIGHT_MISSING, CHAT_UNREACHABLE, NOT_A_CHANNEL, TOKEN_REJECTED, ID_MISMATCH) for a live Telegram channel of the transaction tenant whose authorising bot is connected AND carries the publish authorisation marker: the health row (ok/failing, reason TG_RIGHTS_<verdict>, checked_at now()) and, on a real transition, the account status (pending/degraded -> connected with a granted publish capability whose evidence is the verified rights; connected -> degraded with the reason; version + 1). A publish capability an administrator set to denied is never overwritten. Returns CONNECTED, UNCHANGED, DEGRADED, INACTIVE or NOT_A_CHANNEL. Every written value is fixed by the body. Raises 42501 when the tenant argument is not app.current_tenant_id and 22023 for another verdict. Owner awcms_social_credential_report (column privileges only); EXECUTE for awcms_social_dispatch only.';

-- CREATE OR REPLACE keeps owner and ACL; restated so the file reads on its own.
REVOKE ALL ON FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_social_report_telegram_channel_check(uuid, uuid, text)
  TO awcms_social_dispatch;
