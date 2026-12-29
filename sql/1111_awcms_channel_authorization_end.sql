-- channel_accounts -- the end of a conversation grant (Issue #2358, slice 2;
-- ADR-0205, ADR-0148 section 5, ADR-0174 section 4). Forward-only: sql/830 and
-- sql/1005 are applied and are not edited.
--
-- ## What was missing
--
-- A grant ends when the provider says so: a refresh fails for good, or a call is
-- refused because the person took the permission back. Until now the first case
-- set the grant to `expired` and left the account `connected`, and the second
-- could not be reported at all: the reply role writes nothing.
--
-- ## 1. One trigger ends the accounts
--
-- When a `conversation` grant leaves `active` for `expired` or `failed`, every
-- `connected` account that uses it becomes `degraded` with the reason
-- `AUTHORIZATION_ENDED`, and its health row says the same. It holds for every
-- writer, so the token role still needs no write of an account (the open
-- decision sql/670 recorded). The function is SECURITY DEFINER for that reason
-- alone. A `publishing` grant behaves as before.
--
-- ## 2. The reply job can report a refused token
--
-- `awcms_channel_report_reply_credential_rejected(tenant, account, secret)` is
-- the one function the reply role may execute. It takes no text and no verdict:
-- every value it writes is fixed. It ends the grant only when the refused token
-- is still the stored one. Answers:
--
--   * `ENDED`: the grant is `expired`, the accounts are degraded, one audit row;
--   * `STALE`: another token is stored by now, nothing changed;
--   * `REFRESHING`: a refresh took its lease less than 130 seconds ago (the
--     longest lease of the refresh job), so a new token may be on its way:
--     nothing changed, ask again with the token stored then;
--   * `NOT_ACTIVE`: the grant had already ended;
--   * `NOT_FOUND`: no account of this tenant that this role may reply from.
--
-- What it is not: a compromised reply job can end the grants it can reply from,
-- so people must authorize again. It cannot start, renew or read one through it.
--
-- ## 3. The reply role reads which messages a token may answer
--
-- The `dm` and `comments` rows of the capabilities, besides `reply`. The token
-- policy is unchanged: it still asks for a granted `reply`.
--
-- ## 4. The token role
--
-- Two rules of its guard change, nothing in its grants but one column that is
-- already its own. It may erase both tokens of a conversation grant that ended
-- (and only that), and the expiry of a refresh token may move together with a
-- new refresh token in the leased swap: some providers replace it each time.
--
-- ## 5. One notice per grant that ended
--
-- `ended_notice_at` is stamped by the notice job in the transaction that queues
-- the email, so a grant is told about once. The job runs as `awcms_worker`: it
-- reads who owns the account, who connected it and its name, and that stamp is
-- the only thing on the channel tables it may write.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- ---------------------------------------------------------------------------
-- The notice stamp
-- ---------------------------------------------------------------------------

ALTER TABLE awcms_channel_provider_connections
  ADD COLUMN IF NOT EXISTS ended_notice_at timestamptz;

COMMENT ON COLUMN awcms_channel_provider_connections.ended_notice_at IS
  'Issue #2358 / ADR-0205 -- when the notice job queued the email about the end of this conversation grant. NULL while nobody was told.';

CREATE INDEX IF NOT EXISTS awcms_channel_provider_connections_ended_notice_idx
  ON awcms_channel_provider_connections (tenant_id, id)
  WHERE purpose = 'conversation' AND grant_state = 'expired'
    AND ended_notice_at IS NULL;

GRANT SELECT (connected_by, ended_notice_at, updated_at),
      UPDATE (ended_notice_at)
  ON awcms_channel_provider_connections TO awcms_worker;
GRANT SELECT (display_name) ON awcms_channel_accounts TO awcms_worker;
GRANT SELECT (tenant_id, account_id, tenant_user_id, kind)
  ON awcms_channel_account_assignments TO awcms_worker;

INSERT INTO awcms_email_worker_categories (category)
VALUES ('channel.authorization_ended')
ON CONFLICT (category) DO NOTHING;

-- ---------------------------------------------------------------------------
-- The owner of the two definers: exactly the columns their bodies touch
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_channel_grant_end'
  ) THEN
    CREATE ROLE awcms_channel_grant_end
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_channel_grant_end
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_channel_grant_end;

GRANT SELECT (
  id, tenant_id, provider, purpose, grant_state, access_secret_id,
  refresh_lease_until, version, updated_at
) ON awcms_channel_provider_connections TO awcms_channel_grant_end;
GRANT UPDATE (grant_state, refresh_lease_until, version, updated_at)
  ON awcms_channel_provider_connections TO awcms_channel_grant_end;

GRANT SELECT (
  id, tenant_id, provider, account_kind, connection_id, status, deleted_at,
  version
) ON awcms_channel_accounts TO awcms_channel_grant_end;
GRANT UPDATE (status, status_reason, version, updated_at)
  ON awcms_channel_accounts TO awcms_channel_grant_end;

GRANT SELECT (tenant_id, account_id, capability, state)
  ON awcms_channel_account_capabilities TO awcms_channel_grant_end;

GRANT SELECT (tenant_id, account_id, state, reason_code, checked_at)
  ON awcms_channel_account_health TO awcms_channel_grant_end;
GRANT INSERT (tenant_id, account_id, state, reason_code, checked_at)
  ON awcms_channel_account_health TO awcms_channel_grant_end;
GRANT UPDATE (state, reason_code, checked_at, updated_at)
  ON awcms_channel_account_health TO awcms_channel_grant_end;

GRANT INSERT (
  tenant_id, module_key, action, resource_type, resource_id, severity, message,
  attributes
) ON awcms_audit_events TO awcms_channel_grant_end;

-- ---------------------------------------------------------------------------
-- 1. The accounts of a conversation grant end with it
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_authorization_ended()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.purpose = 'conversation'
     AND OLD.grant_state = 'active'
     AND NEW.grant_state IN ('expired', 'failed') THEN
    -- In id order, as every path that ends several accounts locks them.
    PERFORM 1
    FROM awcms_channel_accounts AS a
    WHERE a.tenant_id = NEW.tenant_id
      AND a.connection_id = NEW.id
      AND a.status = 'connected'
      AND a.deleted_at IS NULL
    ORDER BY a.id
    FOR UPDATE;

    WITH ended AS (
      UPDATE awcms_channel_accounts AS a
      SET status = 'degraded',
          status_reason = 'AUTHORIZATION_ENDED',
          version = a.version + 1,
          updated_at = now()
      WHERE a.tenant_id = NEW.tenant_id
        AND a.connection_id = NEW.id
        AND a.status = 'connected'
        AND a.deleted_at IS NULL
      RETURNING a.id
    )
    INSERT INTO awcms_channel_account_health
      (tenant_id, account_id, state, reason_code, checked_at)
    SELECT NEW.tenant_id, e.id, 'failing', 'AUTHORIZATION_ENDED', now()
    FROM ended AS e
    ON CONFLICT (tenant_id, account_id) DO UPDATE
    SET state = EXCLUDED.state,
        reason_code = EXCLUDED.reason_code,
        checked_at = EXCLUDED.checked_at,
        updated_at = now();
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_channel_provider_connections_authorization_ended()
  FROM PUBLIC;
ALTER FUNCTION awcms_channel_provider_connections_authorization_ended()
  OWNER TO awcms_channel_grant_end;

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_authorization_ended
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_authorization_ended
  BEFORE UPDATE ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_provider_connections_authorization_ended();

-- ---------------------------------------------------------------------------
-- 2. The report of a refused token
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_report_reply_credential_rejected(
  p_tenant_id uuid,
  p_account_id uuid,
  p_secret_id uuid
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_connection_id uuid;
  v_provider text;
  v_grant_state text;
  v_secret_id uuid;
  v_lease_until timestamptz;
  v_updated_at timestamptz;
BEGIN
  IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_secret_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_channel_report_reply_credential_rejected: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- The connection is locked first and the accounts after it, by the trigger:
  -- the order every other path takes them in.
  SELECT c.id, c.provider, c.grant_state, c.access_secret_id,
         c.refresh_lease_until, c.updated_at
    INTO v_connection_id, v_provider, v_grant_state, v_secret_id,
         v_lease_until, v_updated_at
  FROM awcms_channel_provider_connections AS c
  WHERE c.tenant_id = p_tenant_id
    AND c.purpose = 'conversation'
    AND c.id = (
      SELECT a.connection_id
      FROM awcms_channel_accounts AS a
      JOIN awcms_channel_account_capabilities AS k
        ON k.tenant_id = a.tenant_id
       AND k.account_id = a.id
      WHERE a.tenant_id = p_tenant_id
        AND a.id = p_account_id
        AND a.deleted_at IS NULL
        AND (
          (a.provider = 'facebook' AND a.account_kind = 'page')
          OR (a.provider = 'instagram' AND a.account_kind = 'professional_account')
        )
        AND k.capability = 'reply'
        AND k.state = 'granted'
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_grant_state <> 'active' THEN
    RETURN 'NOT_ACTIVE';
  END IF;

  IF v_secret_id IS DISTINCT FROM p_secret_id THEN
    RETURN 'STALE';
  END IF;

  IF v_lease_until > now() AND v_updated_at > now() - interval '130 seconds' THEN
    RETURN 'REFRESHING';
  END IF;

  UPDATE awcms_channel_provider_connections
  SET grant_state = 'expired',
      refresh_lease_until = NULL,
      version = version + 1,
      updated_at = now()
  WHERE tenant_id = p_tenant_id
    AND id = v_connection_id;

  INSERT INTO awcms_audit_events (
    tenant_id, module_key, action, resource_type, resource_id, severity,
    message, attributes
  ) VALUES (
    p_tenant_id, 'channel_accounts',
    'channel_accounts.connection.authorization_ended',
    'channel_provider_connection', v_connection_id::text, 'warning',
    'The provider refused the token of a conversation connection. The connection ended and a person must authorize again.',
    jsonb_build_object(
      'provider', v_provider, 'code', 'TOKEN_REFUSED', 'accountId', p_account_id
    )
  );

  RETURN 'ENDED';
END;
$function$;

COMMENT ON FUNCTION awcms_channel_report_reply_credential_rejected(uuid, uuid, uuid) IS
  'Issue #2358 / ADR-0205. The reply job says that the provider refused the access token of an account it may reply from. Ends the conversation grant of that account (expired) and writes one audit row, only while the refused secret is still the stored one and no refresh is under way; the accounts follow by trigger. Returns ENDED, STALE, REFRESHING, NOT_ACTIVE or NOT_FOUND. Raises 42501 when the tenant argument is not app.current_tenant_id. Every written value is fixed by the body. Owner awcms_channel_grant_end (column privileges only); EXECUTE for awcms_channel_reply only.';

REVOKE ALL ON FUNCTION awcms_channel_report_reply_credential_rejected(uuid, uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_channel_report_reply_credential_rejected(uuid, uuid, uuid)
  TO awcms_channel_reply;
ALTER FUNCTION awcms_channel_report_reply_credential_rejected(uuid, uuid, uuid)
  OWNER TO awcms_channel_grant_end;

-- ---------------------------------------------------------------------------
-- 3. Which messages the token may answer
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS awcms_channel_account_capabilities_channel_reply_only
  ON awcms_channel_account_capabilities;

CREATE POLICY awcms_channel_account_capabilities_channel_reply_only
  ON awcms_channel_account_capabilities
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (capability IN ('reply', 'dm', 'comments'));

-- ---------------------------------------------------------------------------
-- 4. The transitions of the token role (the sql/830 text with the two rules
-- marked `sql/1111`). Acts only for the role.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_requested text[];
BEGIN
  IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE')
     OR EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.auth_mode IS DISTINCT FROM OLD.auth_mode
     OR NEW.business_scope_type IS DISTINCT FROM OLD.business_scope_type
     OR NEW.business_scope_id IS DISTINCT FROM OLD.business_scope_id
     OR NEW.connected_by IS DISTINCT FROM OLD.connected_by
     OR NEW.oauth_state_id IS DISTINCT FROM OLD.oauth_state_id
     OR NEW.external_subject_id IS DISTINCT FROM OLD.external_subject_id
     OR NEW.label IS DISTINCT FROM OLD.label
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'the social token role does not change who or what a connection is for'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version IS DISTINCT FROM OLD.version + 1
     OR NEW.updated_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'the social token role moves a connection version by exactly one and stamps the transaction clock'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.grant_state = 'revoked'
      AND NEW.revoked_at IS DISTINCT FROM now())
     OR (NEW.grant_state <> 'revoked'
         AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'the social token role stamps a revocation with the transaction clock and nothing else'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.expires_at IS NOT NULL AND NEW.expires_at > now() + interval '1 year')
     OR (NEW.refresh_expires_at IS NOT NULL
         AND NEW.refresh_expires_at > now() + interval '1 year')
     OR (NEW.issued_at IS NOT NULL
         AND NEW.issued_at IS DISTINCT FROM OLD.issued_at
         AND (NEW.issued_at > now() + interval '5 minutes'
              OR NEW.issued_at < now() - interval '1 hour'))
     OR (NEW.refresh_lease_until IS NOT NULL
         AND NEW.refresh_lease_until > now() + interval '2 hours') THEN
    RAISE EXCEPTION 'the social token role writes a time outside its bounds'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.access_secret_id IS NOT NULL
     AND NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_secrets s
       WHERE s.tenant_id = NEW.tenant_id
         AND s.id = NEW.access_secret_id
         AND s.purpose = 'provider_access_token'
         AND s.created_by IS NULL
         AND s.created_at = now()
     ) THEN
    RAISE EXCEPTION 'the social token role points a connection only at an access token it just stored'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.provider = 'facebook'
     AND NEW.refresh_secret_id IS NOT NULL
     AND NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id THEN
    RAISE EXCEPTION 'the social token role never stores a refresh token for a Facebook connection'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.refresh_secret_id IS NOT NULL
     AND NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_secrets s
       WHERE s.tenant_id = NEW.tenant_id
         AND s.id = NEW.refresh_secret_id
         AND s.purpose = 'provider_refresh_token'
         AND s.created_by IS NULL
         AND s.created_at = now()
     ) THEN
    RAISE EXCEPTION 'the social token role points a connection only at a refresh token it just stored'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.grant_state = 'pending' AND NEW.grant_state = 'active' THEN
    IF OLD.provider = 'facebook' THEN
      RAISE EXCEPTION 'a Facebook hand-off yields Page connections, never an active grant of its own'
        USING ERRCODE = '23514';
    END IF;

    IF NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NULL THEN
      RAISE EXCEPTION 'the social token role activates a grant only with its hand-off erased and an access token'
        USING ERRCODE = '23514';
    END IF;

    SELECT st.requested_scopes INTO v_requested
    FROM awcms_channel_oauth_states st
    WHERE st.tenant_id = OLD.tenant_id AND st.id = OLD.oauth_state_id;

    IF NOT (NEW.granted_scopes <@ COALESCE(v_requested, '{}'::text[]))
       OR NEW.scope_list_hash IS DISTINCT FROM
          'sha256:' || encode(sha256(convert_to(
            array_to_string(NEW.granted_scopes, ' '), 'UTF8')), 'hex') THEN
      RAISE EXCEPTION 'the social token role records only scopes the person was asked for'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'failed' THEN
    IF NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NOT NULL
       OR NEW.refresh_secret_id IS NOT NULL
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash THEN
      RAISE EXCEPTION 'the social token role fails a grant only with its hand-off erased and no token'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'revoked' THEN
    IF NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NOT NULL
       OR NEW.refresh_secret_id IS NOT NULL
       OR NEW.refresh_lease_until IS NOT NULL
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR OLD.oauth_state_id IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM awcms_channel_provider_connections d
         WHERE d.tenant_id = OLD.tenant_id
           AND d.oauth_state_id = OLD.oauth_state_id
           AND d.id <> OLD.id
           AND d.external_subject_id IS NOT NULL
           AND d.grant_state = 'active'
           AND d.created_at = now()
       ) THEN
      RAISE EXCEPTION 'the social token role closes a hand-off only after deriving its Page connections in the same transaction'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state IN ('active', 'expired') AND NEW.grant_state = 'revoked' THEN
    IF OLD.external_subject_id IS NULL
       OR OLD.created_at >= now() - interval '24 hours'
       OR NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NOT NULL
       OR NEW.refresh_secret_id IS NOT NULL
       OR NEW.refresh_lease_until IS NOT NULL
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at
       OR EXISTS (
         SELECT 1 FROM awcms_channel_accounts a
         WHERE a.tenant_id = OLD.tenant_id
           AND a.connection_id = OLD.id
           AND a.deleted_at IS NULL
           AND a.status <> 'revoked'
       ) THEN
      RAISE EXCEPTION 'the social token role revokes only an unclaimed Page connection older than 24 hours, clearing every token'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'active' AND NEW.grant_state = 'active' THEN
    IF NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.access_secret_id IS NULL THEN
      RAISE EXCEPTION 'the social token role refreshes a live grant without changing its scopes or losing its access token'
        USING ERRCODE = '23514';
    END IF;

    -- ADR-0174 slice S3: a token pointer of a live grant moves only as the
    -- completion of a refresh. The refresh LEASE must have been taken (the
    -- compare-and-set of acquireRefreshLease, one winner), it is released in
    -- the same step, the failure count resets, a NEW access token accompanies
    -- any pointer change, and a new expiry lies ahead. This is defence in
    -- depth against a BUGGY job; it is NOT a bound on a compromised one, which
    -- can take its own lease and then move the pointer (ADR-0174 section 1,
    -- residual risk; sql/479).
    IF (NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id
        OR NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id)
       AND (OLD.refresh_lease_until IS NULL
            OR NEW.refresh_lease_until IS NOT NULL
            OR NEW.refresh_failure_count IS DISTINCT FROM 0
            OR NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id
            OR (NEW.expires_at IS NOT NULL AND NEW.expires_at <= now())) THEN
      RAISE EXCEPTION 'the social token role moves a live token pointer only to complete a leased refresh with a new access token'
        USING ERRCODE = '23514';
    END IF;

    -- Issue #1778 (audit L1 of PR #1777): the expiry of a live grant changes
    -- only together with the access token pointer, that is only in the swap
    -- above. The lease and backoff statements, and any other update, keep it.
    -- Fail-closed: it also refuses a NULL or a lengthened expiry with no
    -- refresh, which hid a grant from the sweep and from the status slice.
    IF NEW.expires_at IS DISTINCT FROM OLD.expires_at
       AND NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id THEN
      RAISE EXCEPTION 'the social token role changes the expiry of a live grant only together with the refreshed access token'
        USING ERRCODE = '23514';
    END IF;

    -- sql/1111 (ADR-0205): the end of the refresh token moves only with a new
    -- refresh token, that is only in the leased swap above.
    IF NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at
       AND (NEW.refresh_secret_id IS NULL
            OR NEW.refresh_secret_id IS NOT DISTINCT FROM OLD.refresh_secret_id
            OR (NEW.refresh_expires_at IS NOT NULL
                AND NEW.refresh_expires_at <= now())) THEN
      RAISE EXCEPTION 'the social token role changes the expiry of a refresh token only together with a new refresh token'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'expired' AND NEW.grant_state = 'expired' THEN
    -- sql/1111 (ADR-0205): the tokens of a conversation grant that ended are
    -- erased, both at once, and nothing else changes.
    IF OLD.purpose <> 'conversation'
       OR (OLD.access_secret_id IS NULL AND OLD.refresh_secret_id IS NULL)
       OR NEW.access_secret_id IS NOT NULL
       OR NEW.refresh_secret_id IS NOT NULL
       OR NEW.refresh_lease_until IS NOT NULL
       OR NEW.refresh_failure_count IS DISTINCT FROM OLD.refresh_failure_count
       OR NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at THEN
      RAISE EXCEPTION 'the social token role only erases the tokens of a conversation grant that ended'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'active' AND NEW.grant_state IN ('expired', 'failed') THEN
    IF NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id
       OR NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id
       OR NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at THEN
      RAISE EXCEPTION 'the social token role ends a live grant without touching its tokens'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'the social token role made a grant transition the connection does not allow'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;
