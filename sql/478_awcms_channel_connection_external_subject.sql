-- channel_accounts -- the schema half of ADR-0174 slice S1 (Issue #1473): the
-- connection's external subject id, the hand-off code that clears its own
-- reference when its ciphertext is deleted, and the index of the unclaimed
-- connection sweep. Forward-only; sql/318 and sql/320 are applied and are NOT
-- edited.
--
-- ## external_subject_id
--
-- ADR-0174 section 2: one connection per Facebook Page. The exchange job (S2)
-- derives one least-privilege Page token per Page the person granted, and
-- writes ONE connection per Page. An operator must then register the matching
-- account, so the connection names the provider-side subject it holds a token
-- for (the Page id). NULL for every connection written before S2 and for any
-- provider whose grant already names one profile or channel.
--
-- The column is not writable by `awcms_social_token` (sql/479 grants it no
-- UPDATE of it), so the unclaimed sweep below can rest on it (audit lesson 5:
-- a retention floor never depends on a column the bounded role can write).
--
-- ## The code hand-off clears its own reference
--
-- `eraseHandoffSecrets` (connection-directory.ts) deletes the authorisation
-- code and the PKCE verifier of a pending connection. Under `awcms_social_token`
-- a secret row is visible, and therefore deletable, only while a pending
-- connection references it (sql/479). The old order (clear the reference, then
-- delete) would leave the code ciphertext invisible to the role and silently
-- undeleted. The code foreign key now clears the reference itself
-- (`ON DELETE SET NULL (pending_code_secret_id)`, as `pkce_secret_id` already
-- does on the OAuth state since sql/318), so the function deletes first and the
-- reference goes with it, for every role. The referential action runs as the
-- table owner; nothing else about the constraint changes.
--
-- ## The unclaimed connection sweep
--
-- ADR-0174 section 2, owner decision Q9: a Page connection that no account
-- claims within 24 hours is revoked and its ciphertext hard-deleted, so
-- unclaimed Page tokens do not accumulate. `sweepUnclaimedConnections` selects
-- in SQL only the rows it will revoke, oldest first, in bounded batches; this
-- partial index serves exactly that predicate.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_channel_provider_connections
  ADD COLUMN IF NOT EXISTS external_subject_id text;

ALTER TABLE awcms_channel_provider_connections
  DROP CONSTRAINT IF EXISTS awcms_channel_provider_connections_external_subject_check;

ALTER TABLE awcms_channel_provider_connections
  ADD CONSTRAINT awcms_channel_provider_connections_external_subject_check
  CHECK (
    external_subject_id IS NULL
    OR external_subject_id ~ '^[A-Za-z0-9_.:-]{1,128}$'
  );

COMMENT ON COLUMN awcms_channel_provider_connections.external_subject_id IS
  'ADR-0174 section 2 (Issue #1473): the provider-side subject this connection holds a token for (the Facebook Page id under one-connection-per-Page). NULL when the grant names no separate subject. Not writable by awcms_social_token; the unclaimed-connection sweep rests on it.';

ALTER TABLE awcms_channel_provider_connections
  DROP CONSTRAINT IF EXISTS awcms_channel_provider_connections_code_secret_fk;

ALTER TABLE awcms_channel_provider_connections
  ADD CONSTRAINT awcms_channel_provider_connections_code_secret_fk
  FOREIGN KEY (tenant_id, pending_code_secret_id)
  REFERENCES awcms_channel_secrets (tenant_id, id)
  ON DELETE SET NULL (pending_code_secret_id);

CREATE INDEX IF NOT EXISTS awcms_channel_provider_connections_unclaimed_idx
  ON awcms_channel_provider_connections (tenant_id, created_at, id)
  WHERE external_subject_id IS NOT NULL
    AND grant_state IN ('active', 'expired', 'failed');

-- ## One credential, one connection (security audit M1 of PR #1609)
--
-- A token secret belongs to exactly one connection. No code path in this
-- repository ever points two connections at one secret (each activation and
-- each refresh stores its own row), but nothing in the schema said so: a role
-- that may move a token pointer (`awcms_social_token`, sql/479) could aim a
-- social connection at another connection's credential and read it through
-- its own policy, and so could the dispatcher. These unique indexes, with the
-- sql/479 guard that a new pointer names only a secret its own transaction
-- created, close that.
--
-- A deployment that already holds a shared pointer (it would have been
-- written by hand) must resolve it first: the check below names the count
-- and the remedy instead of failing on a raw index error.
DO $$
DECLARE
  v_access bigint;
  v_refresh bigint;
BEGIN
  SELECT count(*) INTO v_access FROM (
    SELECT tenant_id, access_secret_id
    FROM awcms_channel_provider_connections
    WHERE access_secret_id IS NOT NULL
    GROUP BY tenant_id, access_secret_id HAVING count(*) > 1
  ) d;
  SELECT count(*) INTO v_refresh FROM (
    SELECT tenant_id, refresh_secret_id
    FROM awcms_channel_provider_connections
    WHERE refresh_secret_id IS NOT NULL
    GROUP BY tenant_id, refresh_secret_id HAVING count(*) > 1
  ) d;

  IF v_access > 0 OR v_refresh > 0 THEN
    RAISE EXCEPTION 'sql/478: % access and % refresh credential(s) are shared by more than one provider connection; each connection must hold its own token. Revoke the extra connections (POST /api/v1/channel-accounts/connections/{id}/revoke) or re-authorise them, then re-run the migration.', v_access, v_refresh
      USING ERRCODE = '23505';
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS awcms_channel_provider_connections_access_secret_unique
  ON awcms_channel_provider_connections (tenant_id, access_secret_id)
  WHERE access_secret_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS awcms_channel_provider_connections_refresh_secret_unique
  ON awcms_channel_provider_connections (tenant_id, refresh_secret_id)
  WHERE refresh_secret_id IS NOT NULL;
