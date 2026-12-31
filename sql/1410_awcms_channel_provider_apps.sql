-- 1410: the provider app of a tenant (Issue #2358, ADR-0205 decision 4; owner
-- decision of 2026-12-31). For Instagram, Facebook and TikTok the conversation
-- permission is held by the app of the tenant; YouTube uses the app of the
-- deployment and has no row here. Nothing switches a provider on.
--
-- ## Where the app secret lives
--
-- In the vault that already holds every channel credential
-- (`awcms_channel_secrets`, AES-256-GCM, associated data over purpose, tenant
-- and row), under the new purpose `provider_app_secret`. This table holds the
-- public app id and the reference. So the existing bounds apply without a new
-- grant:
--
--   * `awcms_app` stores, replaces and erases the ciphertext and cannot SELECT
--     it (sql/1340);
--   * the key rotation job re-encrypts it with every other secret (sql/1086);
--   * the worker, dispatch and reply roles each see a closed list of purposes
--     that does not hold this one.
--
-- ## Who reads it
--
-- `awcms_social_token`, the role of the token jobs, and only through the row of
-- this table that references the secret. It reads four columns here, and it can
-- neither write the table nor insert, change or delete such a secret: the
-- INSERT and DELETE policies of sql/482 and sql/479 are not widened.
--
-- Rollback is a forward migration that drops the table and the policy branch.

CREATE TABLE IF NOT EXISTS awcms_channel_provider_apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  provider text NOT NULL,
  app_id text NOT NULL,
  secret_id uuid NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_channel_provider_apps_tenant_provider_key
    UNIQUE (tenant_id, provider),
  CONSTRAINT awcms_channel_provider_apps_secret_key
    UNIQUE (tenant_id, secret_id),
  CONSTRAINT awcms_channel_provider_apps_provider_check
    CHECK (provider IN ('facebook', 'instagram', 'tiktok')),
  CONSTRAINT awcms_channel_provider_apps_app_id_check
    CHECK (app_id ~ '^[A-Za-z0-9]{1,64}$'),
  CONSTRAINT awcms_channel_provider_apps_secret_fk
    FOREIGN KEY (tenant_id, secret_id)
    REFERENCES awcms_channel_secrets (tenant_id, id),
  CONSTRAINT awcms_channel_provider_apps_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_channel_provider_apps_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_channel_provider_apps_created_by_idx
  ON awcms_channel_provider_apps (tenant_id, created_by);

CREATE INDEX IF NOT EXISTS awcms_channel_provider_apps_updated_by_idx
  ON awcms_channel_provider_apps (tenant_id, updated_by);

COMMENT ON TABLE awcms_channel_provider_apps IS
  'Issue #2358 / ADR-0205 — the provider app of a tenant: the public app id and a reference to the app secret in awcms_channel_secrets (purpose provider_app_secret). One row per tenant and provider. Hard-deleted on removal together with the ciphertext.';

ALTER TABLE awcms_channel_provider_apps ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_provider_apps FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_channel_provider_apps_tenant_isolation
  ON awcms_channel_provider_apps;

CREATE POLICY awcms_channel_provider_apps_tenant_isolation
  ON awcms_channel_provider_apps
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

GRANT SELECT (tenant_id, provider, app_id, secret_id)
  ON awcms_channel_provider_apps TO awcms_social_token;

-- The vault accepts the new purpose.
ALTER TABLE awcms_channel_secrets
  DROP CONSTRAINT IF EXISTS awcms_channel_secrets_purpose_check;

ALTER TABLE awcms_channel_secrets
  ADD CONSTRAINT awcms_channel_secrets_purpose_check CHECK (
    purpose IN (
      'provider_app_secret',
      'provider_access_token',
      'provider_refresh_token',
      'api_token',
      'device_key',
      'bot_token',
      'webhook_signing_secret',
      'oauth_pkce_verifier',
      'oauth_authorization_code'
    )
  );

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('channel_accounts', 'provider_apps', 'configure',
   'Store, replace or remove this tenant''s own provider app (app id and app secret) for Instagram, Facebook or TikTok. Write-only: no API returns the secret (high-risk, MFA enrolment and step-up, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The token role reads the app secret through the one row that references it.
-- The text of sql/482 with one branch added. Last on purpose: a policy change
-- takes an exclusive lock on the vault until this migration commits.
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
    -- Security audit M1: a token THIS transaction stored (the only pointer
    -- target the transition guard admits), so the guard can see it.
    OR (
      purpose IN ('provider_access_token', 'provider_refresh_token')
      AND created_by IS NULL
      AND created_at = now()
    )
    -- sql/1410: the app secret of a tenant's own provider app.
    OR (
      purpose = 'provider_app_secret'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_apps p
        WHERE p.tenant_id = awcms_channel_secrets.tenant_id
          AND p.secret_id = awcms_channel_secrets.id
      )
    )
  );
