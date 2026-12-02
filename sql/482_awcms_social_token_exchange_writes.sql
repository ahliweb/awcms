-- channel_accounts -- what the token-exchange job (`social-publishing:token-exchange`,
-- ADR-0174 slice S2, Issue #1473) may WRITE as `awcms_social_token`, on top
-- of sql/479. Forward-only; sql/478 and sql/479 are NOT edited.
--
-- Slice S1 (sql/479) gave the role the reads and the pending -> active /
-- failed transitions of ONE grant. Slice S2 adds exactly what the Facebook
-- exchange and the scheduled unclaimed sweep need, each bounded by value and
-- not only by column (audit lesson 12), and nothing for the refresh (S3):
--
-- ## 1. One connection per Page (ADR-0174 section 2, owner decision Q3 (a))
--
-- A person's grant yields a USER token; the job derives one Page token per
-- Page and writes ONE connection per Page. The role may INSERT a connection
-- (column grant + RESTRICTIVE policy + BEFORE INSERT guard) only when it is:
--
--   * a Facebook, oauth2, `active` row naming its Page (`external_subject_id`)
--     and carrying the grant's `oauth_state_id`;
--   * derived from a CLAIMED hand-off of that same grant: a `pending`
--     connection of the same tenant, provider, state, person and business
--     scope whose authorisation code is already gone (the job deletes the
--     code and verifier ciphertext when it claims them, so a code is
--     exchanged at most once); the guard LOCKS that hand-off row, so two
--     transactions cannot race past the bounds below;
--   * pointed at ONE access token THIS transaction stored (the sql/479 M1
--     rule), with no refresh token, no lease, no label, version 1 and the
--     transaction clock as its creation and update stamp;
--   * within the time bounds of sql/479 (issued now, expiring within a year);
--   * recording only scopes the person was asked for, with the matching
--     `scope_list_hash`;
--   * not a second connection for the same Page of the same grant, and at
--     most 50 Pages per grant (`MAX_DERIVED_CONNECTIONS_PER_GRANT`).
--
-- The user token itself is never written (owner decision Q2 (a)), and the
-- database enforces it rather than trusting the job (security audit L1 of PR
-- #1638): a Facebook hand-off can only be CLOSED after deriving Page
-- connections, never activated as a grant of its own (`pending -> active` is
-- refused for `facebook`, which is where a user token would land), and no
-- Facebook connection ever gets a refresh token from this role (a Page token
-- has none). The Page rows themselves carry no refresh column in the role's
-- INSERT grant.
--
-- ## 2. The hand-off closes (pending -> revoked)
--
-- Once its Pages are derived, the `pending` row the callback created is
-- closed: `revoked`, `revoked_at = now()`, no reference left, and only while
-- at least one Page connection of the same grant was inserted by THIS
-- transaction. A hand-off that yields no Page is `failed` (sql/479) instead.
--
-- ## 3. The scheduled unclaimed sweep (S1 audit M3 and L4; ADR-0174 Q9)
--
-- S1 ran the 24-hour unclaimed-Page sweep only on the next OAuth start of the
-- tenant. The exchange job now runs it on its schedule, as this role, so the
-- role gains ONE more transition, active|expired -> revoked, and only when:
--
--   * the connection names a Page (`external_subject_id`) and is older than
--     24 hours (`created_at`; neither column is writable by the role, audit
--     lesson 5);
--   * no live account claims it, re-checked by this trigger AFTER the row
--     lock is held (S1 audit L4): an account binding takes a key-share lock
--     on the connection, so the sweep's `FOR UPDATE` orders the two;
--   * every token reference is cleared, `revoked_at = now()`, nothing else
--     changes.
--
-- To see whether an account claims a connection the role may read FOUR
-- columns of the accounts (`tenant_id`, `connection_id`, `status`,
-- `deleted_at`) of the six social providers' accounts bound to a connection
-- (security audit L3 of PR #1638: never a WhatsApp, Mailketing or Telegram
-- account): never an id, a name, an external id or a credential (ADR-0174
-- "cannot read the account list beyond the columns it needs"). An account is
-- bound only to a connection of its own provider (`registerAccount`,
-- CONNECTION_MISMATCH), so a social connection's claims are all visible. The
-- ciphertext of the revoked tokens is deleted in
-- the SAME statement that clears the references (a writable CTE: the delete
-- still sees the tokens through the references, and the foreign key is
-- checked at the end of the statement), so no ciphertext is orphaned.
--
-- `expired` and `failed` of sql/479 keep their meaning; `failed` with a token
-- (an active -> failed grant) is NOT revocable by the role, because it cannot
-- see that token to delete it: the app path (`startOAuthGrant`) keeps
-- sweeping those.
--
-- ## 4. No orphaned token (S1 audit L7)
--
-- A DEFERRED constraint trigger refuses, at commit, a token the role stored in
-- this transaction that no connection references. Every token the role writes
-- therefore belongs to a connection, and the connections it may create are
-- bounded above, so the ciphertext rows the role can add are bounded too.
-- (Moving a live pointer away from an older token, the refresh swap, is slice
-- S3 and still has to be designed: sql/479 and its README say why.)
--
-- ## 5. Audit (ADR-0174 section 4)
--
-- The role writes the audit rows of what it does: an exchange completed
-- (info), an exchange failed (warning), an unclaimed connection revoked
-- (warning), and an unclaimed connection that could not be revoked and was
-- skipped (warning; security audit L4 of PR #1638: one bad row never blocks
-- the batch). RESTRICTIVE WITH CHECK fixes the module, the four actions, their
-- messages, the resource type, a uuid resource id, no actor and only closed
-- attribute values (no token, code or provider text can fit).
--
-- Every new policy, the two triggers and the reworked transition guard are
-- pinned to their EXACT definitions and probed by `security:readiness`.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

GRANT INSERT (
  tenant_id, provider, auth_mode, grant_state, granted_scopes, scope_list_hash,
  issued_at, expires_at, access_secret_id, oauth_state_id, connected_by,
  business_scope_type, business_scope_id, external_subject_id
) ON awcms_channel_provider_connections TO awcms_social_token;

GRANT UPDATE (revoked_at)
  ON awcms_channel_provider_connections TO awcms_social_token;

GRANT SELECT (tenant_id, connection_id, status, deleted_at)
  ON awcms_channel_accounts TO awcms_social_token;

GRANT INSERT (
  tenant_id, actor_tenant_user_id, actor_tenant_id, delegated_grant_id,
  module_key, action, resource_type, resource_id, severity, message,
  attributes, correlation_id
) ON awcms_audit_events TO awcms_social_token;

-- ---------------------------------------------------------------------------
-- Row and value bounds
-- ---------------------------------------------------------------------------

-- A row the role revokes must stay readable to it: PostgreSQL checks the NEW
-- row of an UPDATE whose WHERE reads the table against the SELECT policies
-- too. A revoked connection holds no credential reference (sql/318 CHECK), and
-- the secret policies of sql/479 still admit a token only through an `active`
-- or `expired` connection (or a pending hand-off), so admitting `revoked` here
-- shows the role metadata, never a credential.
DROP POLICY IF EXISTS awcms_channel_provider_connections_social_token_read
  ON awcms_channel_provider_connections;

CREATE POLICY awcms_channel_provider_connections_social_token_read
  ON awcms_channel_provider_connections
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_token
  USING (
    provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
    )
    AND grant_state IN ('pending', 'active', 'expired', 'failed', 'revoked')
  );

-- The UPDATE view stays the sql/479 one; WITH CHECK admits `revoked` as the
-- one state a row may LEAVE the role's view into (the two closing transitions
-- above, decided by the guard). Every other state change still mirrors USING.
DROP POLICY IF EXISTS awcms_channel_provider_connections_social_token_update
  ON awcms_channel_provider_connections;

CREATE POLICY awcms_channel_provider_connections_social_token_update
  ON awcms_channel_provider_connections
  AS RESTRICTIVE
  FOR UPDATE
  TO awcms_social_token
  USING (
    provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
    )
    AND grant_state IN ('pending', 'active', 'expired', 'failed')
  )
  WITH CHECK (
    provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
    )
    AND grant_state IN ('pending', 'active', 'expired', 'failed', 'revoked')
  );

DROP POLICY IF EXISTS awcms_channel_provider_connections_social_token_insert
  ON awcms_channel_provider_connections;

CREATE POLICY awcms_channel_provider_connections_social_token_insert
  ON awcms_channel_provider_connections
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_token
  WITH CHECK (
    provider = 'facebook'
    AND auth_mode = 'oauth2'
    AND grant_state = 'active'
    AND external_subject_id IS NOT NULL
    AND oauth_state_id IS NOT NULL
  );

DROP POLICY IF EXISTS awcms_channel_accounts_social_token_read
  ON awcms_channel_accounts;

CREATE POLICY awcms_channel_accounts_social_token_read
  ON awcms_channel_accounts
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_token
  USING (
    connection_id IS NOT NULL
    AND provider IN (
      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
    )
  );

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
-- The legal transitions, reworked (sql/479 plus the two closing transitions).
-- Acts only for the role; every other writer is unaffected.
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

-- ---------------------------------------------------------------------------
-- One connection per Page: the derivation guard.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_requested text[];
  v_derived integer;
BEGIN
  IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE')
     OR EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.provider IS DISTINCT FROM 'facebook'
     OR NEW.auth_mode IS DISTINCT FROM 'oauth2'
     OR NEW.grant_state IS DISTINCT FROM 'active'
     OR NEW.external_subject_id IS NULL
     OR NEW.oauth_state_id IS NULL
     OR NEW.access_secret_id IS NULL
     OR NEW.refresh_secret_id IS NOT NULL
     OR NEW.pending_code_secret_id IS NOT NULL
     OR NEW.refresh_expires_at IS NOT NULL
     OR NEW.refresh_lease_until IS NOT NULL
     OR NEW.refresh_failure_count IS DISTINCT FROM 0
     OR NEW.revoked_at IS NOT NULL
     OR NEW.label IS NOT NULL
     OR NEW.consent_text_version IS NOT NULL
     OR NEW.redirect_uri_hash IS NOT NULL
     OR NEW.version IS DISTINCT FROM 1
     OR NEW.created_at IS DISTINCT FROM now()
     OR NEW.updated_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'the social token role derives only a fresh, active Facebook Page connection'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.issued_at IS NULL
     OR NEW.issued_at > now() + interval '5 minutes'
     OR NEW.issued_at < now() - interval '1 hour'
     OR (NEW.expires_at IS NOT NULL AND NEW.expires_at > now() + interval '1 year') THEN
    RAISE EXCEPTION 'the social token role writes a time outside its bounds'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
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

  PERFORM 1
  FROM awcms_channel_provider_connections p
  WHERE p.tenant_id = NEW.tenant_id
    AND p.oauth_state_id = NEW.oauth_state_id
    AND p.grant_state = 'pending'
    AND p.pending_code_secret_id IS NULL
    AND p.external_subject_id IS NULL
    AND p.provider = NEW.provider
    AND p.auth_mode = NEW.auth_mode
    AND p.connected_by IS NOT DISTINCT FROM NEW.connected_by
    AND p.business_scope_type IS NOT DISTINCT FROM NEW.business_scope_type
    AND p.business_scope_id IS NOT DISTINCT FROM NEW.business_scope_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'the social token role derives a Page connection only from a claimed hand-off of the same grant'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO v_derived
  FROM awcms_channel_provider_connections d
  WHERE d.tenant_id = NEW.tenant_id
    AND d.oauth_state_id = NEW.oauth_state_id
    AND d.external_subject_id IS NOT NULL;

  IF v_derived >= 50
     OR EXISTS (
       SELECT 1 FROM awcms_channel_provider_connections d
       WHERE d.tenant_id = NEW.tenant_id
         AND d.oauth_state_id = NEW.oauth_state_id
         AND d.external_subject_id = NEW.external_subject_id
     ) THEN
    RAISE EXCEPTION 'the social token role derives each Page once per grant and at most 50 Pages'
      USING ERRCODE = '23514';
  END IF;

  SELECT st.requested_scopes INTO v_requested
  FROM awcms_channel_oauth_states st
  WHERE st.tenant_id = NEW.tenant_id AND st.id = NEW.oauth_state_id;

  IF NOT (NEW.granted_scopes <@ COALESCE(v_requested, '{}'::text[]))
     OR NEW.scope_list_hash IS DISTINCT FROM
        'sha256:' || encode(sha256(convert_to(
          array_to_string(NEW.granted_scopes, ' '), 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'the social token role records only scopes the person was asked for'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_social_token_insert_guard
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_social_token_insert_guard
  BEFORE INSERT ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_provider_connections_social_token_insert_guard();

-- ---------------------------------------------------------------------------
-- No orphaned token (S1 audit L7): checked at COMMIT.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_secrets_social_token_referenced()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE')
     OR EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
       SELECT 1 FROM awcms_channel_secrets s
       WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.id
     )
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_provider_connections c
       WHERE c.tenant_id = NEW.tenant_id
         AND (c.access_secret_id = NEW.id OR c.refresh_secret_id = NEW.id)
     ) THEN
    RAISE EXCEPTION 'the social token role leaves no token it stored without a connection'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_secrets_social_token_referenced
  ON awcms_channel_secrets;

CREATE CONSTRAINT TRIGGER awcms_channel_secrets_social_token_referenced
  AFTER INSERT ON awcms_channel_secrets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_secrets_social_token_referenced();
