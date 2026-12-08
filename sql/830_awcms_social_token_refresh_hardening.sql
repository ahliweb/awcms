-- channel_accounts -- residual hardening of the token-refresh role
-- `awcms_social_token` (ADR-0174 slice S3, Issue #1778: audit L1 and L2 of PR
-- #1777), on top of sql/479, sql/482 and sql/670. Forward-only; none of them is
-- edited (an applied migration is immutable): the audit policy is dropped and
-- re-created, the transition guard is re-created with CREATE OR REPLACE.
--
-- ## 1. L1: the expiry of a live grant grows only with the swap that carries it
--
-- sql/479 bounded a value (an expiry at most a year ahead) but not WHEN it may
-- move. In an `active -> active` update the role could therefore lengthen
-- `expires_at` by months, or set it NULL, with the token pointer unchanged and
-- no refresh at all. The sweep (`selectCandidates`) selects only a connection
-- whose `expires_at` falls inside the refresh window, and the operator status
-- slice reads the same column, so a lengthened or NULL expiry hides a grant
-- that is about to lapse from both. The grant column says WHICH column the role
-- may write, never WHAT it may write there (the lesson of the audit round).
--
-- This file adds ONE clause to the `active -> active` branch, FAIL-CLOSED:
-- `expires_at` may differ from the old row only in an update that also moves
-- the access token pointer. A pointer move is, by sql/670, the completion of a
-- LEASED refresh (the lease was taken, it is released in the same step, the
-- failure count resets, a new access token accompanies the move and a new
-- expiry lies ahead), so the lease and the failure backoff statements
-- (`acquireRefreshLease`, `failRefresh`) can no longer touch the expiry, and
-- nothing but `completeRefresh` can.
--
-- What it does NOT do, and why it is recorded rather than hidden. Inside a
-- swap the role still chooses the new expiry, within the bounds that already
-- existed (ahead of now, at most a year, or NULL when the provider says the
-- token does not expire). A compromised job can take its own lease and swap
-- (sql/670 says so): the swap, not the expiry, is where that risk lives, and
-- it is the residual risk ADR-0174 section 1 and sql/479 state. This clause
-- closes the case of a lengthened or hidden expiry WITHOUT a refresh, which
-- needed no swap and left no token evidence at all.
--
-- ## 2. L2: an audit row names a connection of its own tenant
--
-- The audit policy of sql/670 bounded the SHAPE of a row (closed action,
-- severity and message, closed attribute keys) but not WHAT it is about: the
-- role could write `reauthorisation_required` for any uuid, and
-- `derivedConnections` matched `^[0-9]{1,2}$`, so 99 passed although the
-- exchange guard derives at most 50 Pages per grant. Two bounds are added:
--
--   * the row's `resource_id` must be a connection of the row's own tenant that
--     the role can see (a subquery under the role's own row policies), and a
--     `provider` attribute, when present, must be that connection's provider;
--     `refresh_failed` is admitted only for a connection still `active` (it
--     is retried), `reauthorisation_required` only for one that is `expired`
--     (the grant ended in the same transaction). A forged row for a uuid that
--     is no connection, for another tenant's connection, or one that claims a
--     healthy grant must be authorised again, is refused;
--   * `derivedConnections` is a whole number from 0 to 50, no leading zeros.
--
-- Still free, and recorded: the NUMBER of rows (a connection of the tenant may
-- be named any number of times), and the `code` value inside its 64-letter
-- shape (the refresher's own vocabulary is bounded in the job, not here: the
-- set differs per connector, and a policy cannot know it).
--
-- Both controls are pinned to their EXACT definition by `security:readiness`
-- and probed behaviourally in a rolled-back transaction.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

DROP POLICY IF EXISTS awcms_audit_events_social_token_insert
  ON awcms_audit_events;

CREATE POLICY awcms_audit_events_social_token_insert
  ON awcms_audit_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_token
  WITH CHECK (
    module_key = 'channel_accounts'
    AND resource_type = 'channel_provider_connection'
    AND resource_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND actor_tenant_user_id IS NULL
    AND actor_tenant_id IS NULL
    AND delegated_grant_id IS NULL
    AND (
      correlation_id IS NULL
      OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    AND (
      (
        action = 'channel_accounts.connection.exchange_completed'
        AND severity = 'info'
        AND message = 'A provider connection hand-off was exchanged and its tokens stored.'
      )
      OR (
        action = 'channel_accounts.connection.exchange_failed'
        AND severity = 'warning'
        AND message = 'A provider connection hand-off could not be exchanged; the person must authorise again.'
      )
      OR (
        action = 'channel_accounts.connection.unclaimed_revoked'
        AND severity = 'warning'
        AND message = 'A provider connection that no account claimed within 24 hours was revoked and its tokens erased.'
      )
      OR (
        action = 'channel_accounts.connection.unclaimed_revoke_failed'
        AND severity = 'warning'
        AND message = 'An unclaimed provider connection could not be revoked; the next sweep retries it.'
      )
      OR (
        action = 'channel_accounts.connection.refresh_failed'
        AND severity = 'warning'
        AND message = 'A provider connection token refresh failed; the next attempt follows after the retry interval.'
      )
      OR (
        action = 'channel_accounts.connection.reauthorisation_required'
        AND severity = 'warning'
        AND message = 'A provider connection could not be refreshed and is no longer usable; the person must authorise again.'
      )
    )
    AND jsonb_typeof(attributes) = 'object'
    AND (attributes - ARRAY['provider', 'code', 'derivedConnections']) = '{}'::jsonb
    AND (
      NOT attributes ? 'provider'
      OR (attributes ->> 'provider') IN (
        'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
      )
    )
    AND (
      NOT attributes ? 'code'
      OR (
        jsonb_typeof(attributes -> 'code') = 'string'
        AND (attributes ->> 'code') ~ '^[A-Z][A-Z0-9_]{1,63}$'
      )
    )
    AND (
      NOT attributes ? 'derivedConnections'
      OR (
        jsonb_typeof(attributes -> 'derivedConnections') = 'number'
        AND (attributes ->> 'derivedConnections') ~ '^(0|[1-9]|[1-4][0-9]|50)$'
      )
    )
    AND EXISTS (
      SELECT 1
      FROM awcms_channel_provider_connections c
      WHERE c.tenant_id = awcms_audit_events.tenant_id
        AND c.id::text = awcms_audit_events.resource_id
        AND (
          NOT awcms_audit_events.attributes ? 'provider'
          OR c.provider = (awcms_audit_events.attributes ->> 'provider')
        )
        AND (
          awcms_audit_events.action <> 'channel_accounts.connection.refresh_failed'
          OR c.grant_state = 'active'
        )
        AND (
          awcms_audit_events.action <> 'channel_accounts.connection.reauthorisation_required'
          OR c.grant_state = 'expired'
        )
    )
  );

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
       OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at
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
