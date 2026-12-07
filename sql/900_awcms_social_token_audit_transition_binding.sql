-- channel_accounts -- the audit of the token role `awcms_social_token` is bound
-- to the TRANSITION, not only to the state it left (ADR-0174 slice S3, Issue
-- #1839 item 2, residual of audit M-1 of PR #1824). Forward-only: sql/831 is
-- not edited (an applied migration is immutable); the audit insert policy is
-- dropped and re-created, exactly as sql/831 did to sql/830's.
--
-- ## What was open
--
-- sql/831 bound every action to the state its connection is in, but a state is
-- not a moment: the role (or a job with a bug) could still write
-- `exchange_failed` for a hand-off that failed last week, or
-- `unclaimed_revoked` for a connection a person revoked by hand, because the
-- policy saw `failed` / `revoked` and not that THIS transaction moved it there.
--
-- ## The change
--
-- For the five actions that move a state, the connection row must carry
-- `updated_at = now()`. `now()` is the start of the transaction, so it is true
-- only for a row this very transaction wrote.
--
-- ## Why `updated_at` can be trusted here (verified, not assumed)
--
--   * The token role writes a connection only by UPDATE or INSERT.
--     `awcms_channel_provider_connections_social_token_guard` (BEFORE UPDATE,
--     sql/830) refuses any UPDATE of the role whose `NEW.updated_at` is not
--     `now()`, and the insert guard (sql/482) refuses any INSERT whose
--     `updated_at` is not `now()`. The role therefore cannot write a past or a
--     future clock; it can only stamp the transaction clock.
--   * Every statement of the jobs that moves a state stamps `updated_at =
--     now()` in the same transaction as the audit row it precedes:
--     failConnectionGrant (pending -> failed), activateConnectionGrant
--     (pending -> active), the hand-off close of deriveConnectionsFromGrant
--     (pending -> revoked), revokeUnclaimedConnection (-> revoked) and
--     failRefresh (active -> expired, and the backoff of an active grant).
--     `finalise`, `runTokenExchangeForTenant` (orphans, unreadable hand-off),
--     `revokeUnclaimedConnection` and `failAttempt` each write the audit row
--     in that same `inTenantWork` transaction.
--   * No other trigger touches `updated_at`, so nothing can move it behind
--     the guard's back. A person or the app role changing the row stamps their
--     own transaction's clock, which the token role's transaction never shares.
--   * `updated_at` is written by SQL `now()` and compared with SQL `now()`, so
--     both are the same microsecond value (no application clock is involved).
--
-- ## The one exception, and why it is named rather than hidden
--
-- `unclaimed_revoke_failed` is written AFTER the savepoint of the failed
-- revocation rolled back (see sweepUnclaimedConnections), so by construction
-- NO state moved and `updated_at` still holds its old value: it cannot carry
-- the transaction clock, and requiring it would refuse every legitimate row.
-- It is bound by state alone (`active` / `expired`, sql/831) and says only that
-- a revocation FAILED, never that anything changed. Its residual is recorded in
-- ADR-0174 section 4: the role can claim a failed revocation for an eligible
-- connection. It cannot claim a state change that did not happen.
--
-- ## What it still does not do
--
-- The audit row is tied to "this transaction wrote that connection", not to
-- one named statement: a job that legitimately leased a refresh (active ->
-- active, `updated_at = now()`) in the same transaction can still write
-- `refresh_failed` for that very connection. That is the same job doing its
-- own work on the same row, and the residual L1 of ADR-0174 (a compromised job
-- is not bounded by its own audit) stands.
--
-- ## The grant the policy needs
--
-- The policy reads `c.updated_at` as the role, and the role could UPDATE that
-- column (sql/479) but not SELECT it: without the grant every audit row is
-- refused with `permission denied` (found by the positive control, not
-- assumed). `GRANT SELECT (updated_at)` is one non-sensitive timestamp on rows
-- the role's read policy already admits; no credential column is added.
-- `SOCIAL_TOKEN_COLUMN_GRANTS` in `security:readiness` pins the exact set.
--
-- ## Shape
--
-- A second CASE table with NO `ELSE`, beside sql/831's state table: an action
-- added to one and forgotten in the other yields NULL, and a NULL refuses the
-- row (fail-closed). Pinned to its EXACT definition by `security:readiness`
-- and probed behaviourally in a rolled-back transaction.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

GRANT SELECT (updated_at)
  ON awcms_channel_provider_connections TO awcms_social_token;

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
        -- Every action names the state its connection is in WHEN THE ROW IS
        -- WRITTEN (sql/831). The table is exhaustive and closed: an action
        -- with no entry here yields NULL, which refuses the row.
        AND c.grant_state = ANY (
          CASE awcms_audit_events.action
            WHEN 'channel_accounts.connection.exchange_completed'
              THEN ARRAY['active', 'revoked']
            WHEN 'channel_accounts.connection.exchange_failed'
              THEN ARRAY['failed']
            WHEN 'channel_accounts.connection.unclaimed_revoked'
              THEN ARRAY['revoked']
            WHEN 'channel_accounts.connection.unclaimed_revoke_failed'
              THEN ARRAY['active', 'expired']
            WHEN 'channel_accounts.connection.refresh_failed'
              THEN ARRAY['active']
            WHEN 'channel_accounts.connection.reauthorisation_required'
              THEN ARRAY['expired']
          END
        )
        -- Every action that MOVES a state also names the moment: the row it
        -- is about was written by THIS transaction (sql/900). `now()` is the
        -- start of the transaction, and the identity guard already forces the
        -- token role to stamp `updated_at = now()` on every UPDATE it makes,
        -- so the role cannot write a past or a future value there. The one
        -- action whose state did not move is named and allowed explicitly; an
        -- action with no entry yields NULL, which refuses the row.
        AND (
          CASE awcms_audit_events.action
            WHEN 'channel_accounts.connection.exchange_completed'
              THEN c.updated_at = now()
            WHEN 'channel_accounts.connection.exchange_failed'
              THEN c.updated_at = now()
            WHEN 'channel_accounts.connection.unclaimed_revoked'
              THEN c.updated_at = now()
            WHEN 'channel_accounts.connection.refresh_failed'
              THEN c.updated_at = now()
            WHEN 'channel_accounts.connection.reauthorisation_required'
              THEN c.updated_at = now()
            WHEN 'channel_accounts.connection.unclaimed_revoke_failed'
              THEN true
          END
        )
    )
  );
