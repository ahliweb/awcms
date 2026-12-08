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
--     WhatsApp, Mailketing or Telegram credential, never a token reached
--     through the wrong column. The one unreferenced token row it sees is a
--     token THIS transaction created (`created_by IS NULL`, `created_at =
--     now()`), which it needs to point a connection at it (security audit
--     M1, below).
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
--       pending -> active (hand-off erased, an access token pointed to),
--       pending -> failed (hand-off erased, no token),
--       active  -> active (lease, refresh, swap; scopes and issue time fixed),
--       active  -> expired | failed (lease and failure count only).
--     `expired`, `failed` and `revoked` are terminal for this role. The trigger
--     also refuses any change of tenant, provider, auth mode, business scope,
--     `connected_by`, state reference, external subject id, label, revocation
--     stamp or creation stamp; it requires the version to move by exactly
--     one and `updated_at` to be the transaction clock (audit L3); it bounds
--     `expires_at` and `refresh_expires_at` to one year ahead, a newly written
--     `issued_at` to the present, and a lease to two hours; an activation
--     records only scopes the OAuth state requested, with the matching
--     `scope_list_hash`. The code reference of a pending connection clears
--     itself when its ciphertext is deleted (sql/478), so the role makes no
--     `pending -> pending` update at all.
--   * Security audit M1 (proved before the fix: the role pointed a live
--     social connection at a WhatsApp Cloud token of the same purpose and
--     read its ciphertext, and the dispatcher's view followed the pointer):
--     a NEW `access_secret_id` / `refresh_secret_id` may name only a secret of
--     the matching purpose that this transaction created, with no
--     `created_by`, and sql/478's unique indexes keep two connections from
--     sharing one. A credential of any other connection or account was
--     created by an earlier transaction and is refused.
--   * No INSERT of a connection (the per-Page rows of ADR-0174 section 2 are
--     slice S2, reviewed with the exchange job), no write of an account, no
--     UPDATE of a secret. The refresh swap of ADR-0174 section 4 is slice S3,
--     and it cannot be "insert + delete" as written: the old token is still
--     referenced while it is live (the foreign key refuses the delete), and
--     once the pointer moves the old row is no longer visible to the role, so
--     it would be orphaned. S3 must design the swap (for example an
--     `ON DELETE SET NULL` delete-first order or a reviewed definer) with its
--     own review.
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
-- `requested_scopes`: the transition guard bounds the granted scopes of an
-- activation by what the person was asked for.
GRANT SELECT (id, tenant_id, pkce_secret_id, requested_scopes)
  ON awcms_channel_oauth_states TO awcms_social_token;

-- The secret store's `resolve`, `put` and `remove`. No UPDATE: `replace` is
-- not this role's (the S3 swap is still to be designed, see above).
-- `created_by` and `created_at`: the transition guard admits a new token
-- pointer only to a secret this transaction created (security audit M1).
GRANT SELECT (id, tenant_id, purpose, ciphertext, created_by, created_at)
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
    OR (
      purpose IN ('provider_access_token', 'provider_refresh_token')
      AND created_by IS NULL
      AND created_at = now()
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
    OR (
      purpose IN ('provider_access_token', 'provider_refresh_token')
      AND created_by IS NULL
      AND created_at = now()
    )
  );

-- ---------------------------------------------------------------------------
-- The legal transitions (ADR-0174 section 1). Acts only for the role; every
-- other writer (`awcms_app`'s operator revoke, the referential action that
-- clears a deleted code reference) is unaffected.
-- ---------------------------------------------------------------------------

-- Security audit M1 (the two pointer checks below): a NEW token pointer may
-- name only a secret of the matching purpose that THIS transaction created (no
-- operator stamp, created at the transaction clock, a column the role cannot
-- write). An existing credential of any other connection or account was
-- created by an earlier transaction and is refused; the unique indexes of
-- sql/478 keep two connections from sharing one.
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
     OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'the social token role does not change who or what a connection is for'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version IS DISTINCT FROM OLD.version + 1
     OR NEW.updated_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'the social token role moves a connection version by exactly one and stamps the transaction clock'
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
