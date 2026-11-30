-- channel_accounts -- the THIRD social-credential role, `awcms_social_token`,
-- through which the token-exchange and token-refresh jobs (ADR-0174 sections 1
-- and 4, owner decision Q1 (a)) will write provider tokens into the vault.
-- Slice S1 of ADR-0174 (Issue #1473). Forward-only.
--
-- ## Why a third role
--
-- The credential CONSUMER exists and is hardened: `awcms_social_dispatch`
-- (sql/358, sql/373, sql/426, sql/427) reads one live access token per publish
-- and writes no secret. The PRODUCER does not exist: nothing puts a provider
-- token into `awcms_channel_secrets`. Whoever writes it first would reach for
-- `awcms_app` (every table, ADR-0162's named exception) or a widened
-- `awcms_social_dispatch` (minting and decrypting authority in one principal,
-- the shape the H1 audit finding rejected). This file creates the narrow
-- principal instead. `awcms_social_dispatch`, `awcms_worker` and their
-- policies are NOT touched: nothing either of them can read widens.
--
-- ## What the role may READ (RESTRICTIVE, ANDed with tenant isolation)
--
--   * connections of the six social providers in `pending`, `active`,
--     `expired` or `failed` (never `revoked`, never another provider);
--   * the OAuth state a PENDING social connection references (for its PKCE
--     verifier reference);
--   * in `awcms_channel_secrets`, each purpose only through the one column
--     that references it:
--       - `oauth_authorization_code` = the `pending_code_secret_id` of a
--         pending social connection,
--       - `oauth_pkce_verifier` = the `pkce_secret_id` of the state a pending
--         social connection references,
--       - `provider_access_token` = the `access_secret_id`, and
--         `provider_refresh_token` = the `refresh_secret_id`, of an `active`
--         or `expired` social connection.
--     Never a webhook secret, bot token, API token or device key, never a
--     WhatsApp, Mailketing or Telegram credential, never an unreferenced row,
--     never a token reached through the wrong column.
--   * the tenant list and the module switches (the per-tenant job loop).
--   * NOTHING of `awcms_channel_accounts` or its capabilities: the role runs no
--     operator action and sees no account list (ADR-0174 "No ambient
--     authority").
--
-- ## What the role may WRITE, bounded by value and not only by column
--
--   * INSERT a secret: purposes `provider_access_token` and
--     `provider_refresh_token` only, with no `created_by` stamp (WITH CHECK).
--   * DELETE a secret: only a row it can already see (USING mirrors the read
--     policy). This includes the code and verifier of a pending hand-off:
--     `eraseHandoffSecrets` destroys them when the exchange activates or fails
--     the grant, which ADR-0174 keeps as the single implementation (stated
--     deviation from "the two token purposes" in ADR-0174 section 1: the role
--     must be able to erase what it consumed, never more).
--   * UPDATE a connection: only the token-pointer and lifecycle columns
--     (column grant), only on rows it can see, never moving a row out of its
--     own view (WITH CHECK mirrors USING), and only along the legal
--     transitions, enforced by the BEFORE UPDATE trigger below:
--       pending -> pending (clear the code reference, nothing else),
--       pending -> active (hand-off erased, an access token pointed to),
--       pending -> failed (hand-off erased, no token),
--       active  -> active (lease, refresh, swap; scopes and issue time fixed),
--       active  -> expired | failed (lease and failure count only).
--     `expired`, `failed` and `revoked` are terminal for this role. The trigger
--     also refuses any change of tenant, provider, auth mode, business scope,
--     `connected_by`, state reference, external subject id, label, revocation
--     stamp or creation stamp, a version jump other than +1, and an
--     `updated_at` other than the transaction clock.
--   * No INSERT of a connection (the per-Page rows of ADR-0174 section 2 are
--     slice S2, reviewed with the exchange job), no write of an account, no
--     UPDATE of a secret (the refresh swap of section 4 inserts the new
--     ciphertext and deletes the old one; slice S3).
--
-- Every policy is pinned to its EXACT canonical expression and probed
-- behaviourally in a rolled-back transaction by `security:readiness`.
--
-- ## Activation (opt-in, like every dedicated role)
--
-- The role ships NOLOGIN and passwordless, a member of no role, with the
-- dedicated-role session timeouts. Nothing connects as it in this slice: the
-- jobs, their `dedicated-role job` class in `scripts/jobs-env-allowlist.ts`
-- and the `config:validate` app-secret separation are slice S2.
--
-- Residual risk once activated (ADR-0174 section 1, stated, not removed): a
-- compromised token job that sets the tenant setting can read the refresh and
-- access tokens of the six providers' live connections of every tenant, and
-- can point a connection at a token of its choosing.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_social_token'
  ) THEN
    CREATE ROLE awcms_social_token
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_social_token
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

-- The dedicated-role session bound (sql/428, the re-audit of #1483 Low-2):
-- a session of the role cannot hold a lock on a connection row for long.
ALTER ROLE awcms_social_token SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE awcms_social_token SET transaction_timeout = '30s';

GRANT USAGE ON SCHEMA public TO awcms_social_token;

-- The per-tenant job loop (the dispatch job's pattern, sql/373).
GRANT SELECT (id, status) ON awcms_tenants TO awcms_social_token;
GRANT SELECT (tenant_id, module_key, enabled)
  ON awcms_tenant_modules TO awcms_social_token;

-- `fetchConnection` (CONNECTION_COLUMNS), `eraseHandoffSecrets`,
-- `activateConnectionGrant`, `failConnectionGrant`, `acquireRefreshLease`,
-- `completeRefresh` and `failRefresh` read exactly these.
GRANT SELECT (
  id, tenant_id, provider, auth_mode, grant_state, label, granted_scopes,
  issued_at, expires_at, refresh_expires_at, revoked_at, access_secret_id,
  refresh_secret_id, pending_code_secret_id, oauth_state_id, connected_by,
  business_scope_type, business_scope_id, refresh_lease_until,
  refresh_failure_count, version, created_at, external_subject_id
) ON awcms_channel_provider_connections TO awcms_social_token;

-- The token-pointer and lifecycle columns, nothing else.
GRANT UPDATE (
  grant_state, access_secret_id, refresh_secret_id, pending_code_secret_id,
  granted_scopes, scope_list_hash, issued_at, expires_at, refresh_expires_at,
  refresh_lease_until, refresh_failure_count, updated_at, version
) ON awcms_channel_provider_connections TO awcms_social_token;

-- `eraseHandoffSecrets` joins the state for its PKCE verifier reference.
GRANT SELECT (id, tenant_id, pkce_secret_id)
  ON awcms_channel_oauth_states TO awcms_social_token;

-- The secret store's `resolve`, `put` and `remove`. No UPDATE: `replace` is
-- not this role's (slice S3 swaps by insert + delete).
GRANT SELECT (id, tenant_id, purpose, ciphertext)
  ON awcms_channel_secrets TO awcms_social_token;
GRANT INSERT (id, tenant_id, purpose, ciphertext, key_id, created_by)
  ON awcms_channel_secrets TO awcms_social_token;
GRANT DELETE ON awcms_channel_secrets TO awcms_social_token;

-- ---------------------------------------------------------------------------
-- Row and value bounds.
-- ---------------------------------------------------------------------------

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
    AND grant_state IN ('pending', 'active', 'expired', 'failed')
  );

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
    AND grant_state IN ('pending', 'active', 'expired', 'failed')
  );

DROP POLICY IF EXISTS awcms_channel_oauth_states_social_token_read
  ON awcms_channel_oauth_states;

CREATE POLICY awcms_channel_oauth_states_social_token_read
  ON awcms_channel_oauth_states
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_token
  USING (
    EXISTS (
      SELECT 1
      FROM awcms_channel_provider_connections c
      WHERE c.tenant_id = awcms_channel_oauth_states.tenant_id
        AND c.oauth_state_id = awcms_channel_oauth_states.id
        AND c.grant_state = 'pending'
        AND c.provider IN (
          'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
        )
    )
  );

DROP POLICY IF EXISTS awcms_channel_secrets_social_token_read
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_social_token_read
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_token
  USING (
    (
      purpose = 'oauth_authorization_code'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.pending_code_secret_id = awcms_channel_secrets.id
          AND c.grant_state = 'pending'
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'oauth_pkce_verifier'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_oauth_states s
        JOIN awcms_channel_provider_connections c
          ON c.tenant_id = s.tenant_id
         AND c.oauth_state_id = s.id
        WHERE s.tenant_id = awcms_channel_secrets.tenant_id
          AND s.pkce_secret_id = awcms_channel_secrets.id
          AND c.grant_state = 'pending'
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'provider_access_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.access_secret_id = awcms_channel_secrets.id
          AND c.grant_state IN ('active', 'expired')
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'provider_refresh_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.refresh_secret_id = awcms_channel_secrets.id
          AND c.grant_state IN ('active', 'expired')
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
  );

DROP POLICY IF EXISTS awcms_channel_secrets_social_token_insert
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_social_token_insert
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_social_token
  WITH CHECK (
    purpose IN ('provider_access_token', 'provider_refresh_token')
    AND created_by IS NULL
  );

DROP POLICY IF EXISTS awcms_channel_secrets_social_token_delete
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_social_token_delete
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_social_token
  USING (
    (
      purpose = 'oauth_authorization_code'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.pending_code_secret_id = awcms_channel_secrets.id
          AND c.grant_state = 'pending'
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'oauth_pkce_verifier'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_oauth_states s
        JOIN awcms_channel_provider_connections c
          ON c.tenant_id = s.tenant_id
         AND c.oauth_state_id = s.id
        WHERE s.tenant_id = awcms_channel_secrets.tenant_id
          AND s.pkce_secret_id = awcms_channel_secrets.id
          AND c.grant_state = 'pending'
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'provider_access_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.access_secret_id = awcms_channel_secrets.id
          AND c.grant_state IN ('active', 'expired')
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
    OR (
      purpose = 'provider_refresh_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.refresh_secret_id = awcms_channel_secrets.id
          AND c.grant_state IN ('active', 'expired')
          AND c.provider IN (
            'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'
          )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- The legal transitions (ADR-0174 section 1). Acts only for the role; every
-- other writer (`awcms_app`'s operator revoke, the referential action that
-- clears a deleted code reference) is unaffected.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_social_token' THEN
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
     OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'the social token role does not change who or what a connection is for'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version IS DISTINCT FROM OLD.version
     AND NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'the social token role moves a connection version by one'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.updated_at IS DISTINCT FROM OLD.updated_at
     AND NEW.updated_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'the social token role stamps updated_at with the transaction clock'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.grant_state = 'pending' AND NEW.grant_state = 'pending' THEN
    IF (NEW.pending_code_secret_id IS NOT NULL
        AND NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id)
       OR NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id
       OR NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id
       OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes
       OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at
       OR NEW.refresh_lease_until IS DISTINCT FROM OLD.refresh_lease_until
       OR NEW.refresh_failure_count IS DISTINCT FROM OLD.refresh_failure_count THEN
      RAISE EXCEPTION 'the social token role only clears the hand-off of a pending connection'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'active' THEN
    IF NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NULL THEN
      RAISE EXCEPTION 'the social token role activates a grant only with its hand-off erased and an access token'
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'failed' THEN
    IF NEW.pending_code_secret_id IS NOT NULL
       OR NEW.access_secret_id IS NOT NULL
       OR NEW.refresh_secret_id IS NOT NULL THEN
      RAISE EXCEPTION 'the social token role fails a grant only with its hand-off erased and no token'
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

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_social_token_guard
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_social_token_guard
  BEFORE UPDATE ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_provider_connections_social_token_guard();
