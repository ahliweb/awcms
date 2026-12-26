-- channel_accounts -- the SEPARATE database role through which a job that
-- REPLIES (to a direct message or a comment) may read an access token (Issue
-- #2333, ADR-0148 section 5, ADR-0174). Forward-only.
--
-- ## Why a separate role
--
-- `awcms_social_dispatch` reads the token of an account that may PUBLISH, and
-- `awcms_social_token` reads tokens in order to refresh them. Widening either to
-- accounts that may only reply would give one compromised job both powers. This
-- file touches neither: no existing role, grant or policy changes.
--
-- ## What the role can read
--
-- Column SELECT on four tables and nothing else; no write, no function. A secret
-- row is visible only when ALL of these hold:
--
--   * its purpose is `provider_access_token`;
--   * it is the `access_secret_id` of a connection whose grant is `active` and
--     has not passed its expiry;
--   * a `connected`, not deleted account of the same provider uses that
--     connection directly;
--   * the account is a Facebook Page or an Instagram professional account, the
--     two kinds whose token this repository can obtain today;
--   * the account's `reply` capability is `granted`.
--
-- A further provider widens the pair test in its own migration, reviewed with
-- its connector (the rule of sql/427). The evidence and the matrix version of
-- the grant are checked by the resolver, not here.
--
-- The policy is keyed on the CONNECTION. Which account a request is for is
-- checked by `resolveReplyCredential` before any secret is read.
--
-- ## Activation
--
-- NOLOGIN and passwordless, a member of no role. Nothing connects as it and no
-- job holds the key ring for it: the module that sends replies brings its own
-- job and connection string, after its own security review.
--
-- Residual risk once activated: a compromised reply job that sets the tenant
-- setting can read the access token of every reply-granted account of every
-- tenant. The same token can also publish when the provider granted it that
-- permission; the database cannot tell the two apart.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_channel_reply'
  ) THEN
    CREATE ROLE awcms_channel_reply
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_channel_reply
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;

ALTER ROLE awcms_channel_reply SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE awcms_channel_reply SET transaction_timeout = '30s';

GRANT USAGE ON SCHEMA public TO awcms_channel_reply;

-- Exactly what `resolveReplyCredential` and the policies below read.
GRANT SELECT (
  id, tenant_id, business_scope_type, business_scope_id, provider,
  account_kind, external_id, auth_mode, connection_id, parent_account_id,
  secret_id, status, deleted_at
) ON awcms_channel_accounts TO awcms_channel_reply;

GRANT SELECT (
  tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
  matrix_version
) ON awcms_channel_account_capabilities TO awcms_channel_reply;

GRANT SELECT (
  id, tenant_id, provider, grant_state, access_secret_id, expires_at
) ON awcms_channel_provider_connections TO awcms_channel_reply;

GRANT SELECT (id, tenant_id, purpose, ciphertext)
  ON awcms_channel_secrets TO awcms_channel_reply;

DROP POLICY IF EXISTS awcms_channel_accounts_channel_reply_providers
  ON awcms_channel_accounts;

CREATE POLICY awcms_channel_accounts_channel_reply_providers
  ON awcms_channel_accounts
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (provider IN ('facebook', 'instagram'));

DROP POLICY IF EXISTS awcms_channel_account_capabilities_channel_reply_only
  ON awcms_channel_account_capabilities;

CREATE POLICY awcms_channel_account_capabilities_channel_reply_only
  ON awcms_channel_account_capabilities
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (capability = 'reply');

DROP POLICY IF EXISTS awcms_channel_provider_connections_channel_reply_providers
  ON awcms_channel_provider_connections;

CREATE POLICY awcms_channel_provider_connections_channel_reply_providers
  ON awcms_channel_provider_connections
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (provider IN ('facebook', 'instagram'));

DROP POLICY IF EXISTS awcms_channel_secrets_channel_reply_token
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_channel_reply_token
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (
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
        AND c.grant_state = 'active'
        AND (c.expires_at IS NULL OR c.expires_at > now())
        AND (
          (a.provider = 'facebook' AND a.account_kind = 'page')
          OR (a.provider = 'instagram' AND a.account_kind = 'professional_account')
        )
        AND a.deleted_at IS NULL
        AND a.status = 'connected'
        AND k.capability = 'reply'
        AND k.state = 'granted'
    )
  );
