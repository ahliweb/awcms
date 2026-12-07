-- channel_accounts -- what the token-refresh job (`social-publishing:token-refresh`,
-- ADR-0174 slice S3, Issue #1473) may WRITE as `awcms_social_token`, on top of
-- sql/479 and sql/482. Forward-only; neither is edited.
--
-- Slices S1 and S2 gave the role everything a refresh READS and the lifecycle
-- columns it writes (lease, failure count, expiry, the two token pointers). S3
-- adds exactly two bounds, and no new grant:
--
-- ## 1. The refresh swap (sql/479 said S3 must design it)
--
-- A refresh replaces the live tokens of a connection. The role has no UPDATE on
-- `awcms_channel_secrets` (an in-place overwrite would let it rewrite any
-- visible token), so the swap is: INSERT the new token(s) (sql/479: only the two
-- token purposes, `created_by IS NULL`), then ONE statement that repoints the
-- connection and deletes the old ciphertext (a writable CTE, as sql/482's
-- unclaimed sweep): the DELETE policy still sees the old token through the
-- pointer the same statement moves, and the foreign key is checked at the end
-- of the statement. Two statements would leave the role unable to see, so to
-- delete, the old token. A refresh token the provider ROTATED is inserted
-- before the old one is deleted, in the same transaction and statement, so a
-- crash never leaves the connection without a usable refresh token.
--
-- The guard of sql/479 already admitted a new pointer only to a token THIS
-- transaction stored (audit M1). Nothing bounded WHEN. This file adds, in an
-- `active -> active` update, a leased-swap clause: a token pointer moves only
-- as the completion of a LEASED refresh (the lease was taken, it is released in
-- the same step, the failure count resets, a new access token accompanies the
-- move and any new expiry lies ahead). `completeRefresh` is that single
-- statement.
--
-- What the clause is, and is not. It is defence in depth against a BUGGY job (a
-- code path that repoints a connection outside a refresh) and it makes every
-- legitimate swap leave the same shape of evidence. It is NOT a bound on a
-- COMPROMISED job: that role can take the lease itself (the lease is only a
-- compare-and-set column it may write) and then move the pointer, in two
-- transactions or in one. The compromised-job risk (a token of its own
-- choosing, the readable refresh tokens) stays what ADR-0174 section 1 states
-- as residual and sql/479 recorded; the bounds that hold against it are the
-- ones that do not depend on the lease: the token must be one this
-- transaction stored, of the right purpose, with no creator, never for a
-- Facebook refresh token, the scopes never change, the tenant row-level
-- policies, and the audit rows.
--
-- ## 2. The audit rows of a refresh
--
-- Two more actions join the four of sql/482 (closed messages, closed attribute
-- values; no token, code or provider text can fit): a refresh that failed and
-- will be retried (`warning`), and a grant that can no longer be refreshed and
-- must be authorised again (`warning`). A routine success is counted by metric,
-- not audited (a one-hour provider would write a row per connection per hour).
--
-- ## What this file deliberately does NOT do
--
-- It grants the role no write of an account. ADR-0174 section 4 says a grant
-- that can no longer be refreshed also degrades its accounts; that needs an
-- account UPDATE (or a reviewed definer, as sql/426 did for the dispatcher), a
-- write the role must not have. The grant ends (`expired`), which the
-- dispatcher answers `CONNECTION_EXPIRED`, a HOLD reason (12 holds of 15
-- minutes, then `HOLD_EXHAUSTED`), and the operator status slice (S4) reads the
-- connection. Recorded as an open decision.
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
        AND (attributes ->> 'derivedConnections') ~ '^[0-9]{1,2}$'
      )
    )
  );

-- ---------------------------------------------------------------------------
-- The legal transitions, with the leased-swap clause (the sql/482 text plus one
-- clause in the active -> active branch). Acts only for the role.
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
