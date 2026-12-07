-- channel_accounts -- every audit action of the token role `awcms_social_token`
-- is bound to the state of the connection it is about (ADR-0174 slice S3,
-- Issue #1825: audit M-1 of PR #1824). Forward-only: sql/830 is not edited
-- (an applied migration is immutable); the audit insert policy is dropped and
-- re-created, exactly as sql/830 did to sql/670's.
--
-- ## What was open
--
-- sql/830 bound only `refresh_failed` (the connection must be `active`) and
-- `reauthorisation_required` (it must be `expired`). The other four actions
-- were checked for shape, tenant and provider but not for state, so the role
-- (or a job with a bug) could write `unclaimed_revoked`, whose message says
-- "tokens erased", for a perfectly healthy `active` connection, and the audit
-- trail would claim something that never happened.
--
-- ## The state each action implies, from the order the jobs actually write
--
-- Every audit row is written AFTER the statement that changes the state and
-- INSIDE the same transaction, and the policy sees the state at the moment of
-- the INSERT (verified in `token-exchange-run.ts`, `connection-directory.ts`
-- and `token-refresh-run.ts`, and by the integration tests that run the real
-- jobs as the role):
--
--   exchange_failed           -> failed    failConnectionGrant moved the
--        hand-off pending -> failed, then the row (the unreadable hand-off,
--        the orphan sweep, a refused finalise, a provider failure: all four).
--   exchange_completed        -> active    activateConnectionGrant (a provider
--        that grants to one profile), or
--                             -> revoked   deriveConnectionsFromGrant closed a
--        Facebook hand-off after deriving its Page connections (the hand-off
--        is the row the audit names, and it is `revoked` by then).
--   unclaimed_revoked         -> revoked   revokeUnclaimedConnection, row lock
--        held, UPDATE ... grant_state = 'revoked', then the row.
--   unclaimed_revoke_failed   -> active / expired   written AFTER the savepoint
--        of the failed revocation rolled back, so the connection is as it was:
--        the sweep selects only `active` and `expired` rows for the token role.
--   refresh_failed            -> active    failRefresh backed off (sql/830).
--   reauthorisation_required  -> expired   failRefresh ended the grant (sql/830).
--
-- The role reads `revoked` rows since sql/482 (the read policy), which is what
-- lets the subquery below see the two `revoked` cases.
--
-- ## Shape
--
-- One CASE table instead of one clause per action: an action added to the
-- list above and forgotten here yields NULL for `ANY`, and a NULL refuses the
-- row (fail-closed), where a forgotten clause per action would admit it for
-- every state.
--
-- ## What it does NOT do, and why it is recorded rather than hidden
--
-- A state is not a moment: the policy cannot tell that the transition happened
-- in THIS transaction, so the role can still write `exchange_failed` for a
-- hand-off that failed last week, or `unclaimed_revoked` for a connection a
-- person revoked by hand. It can no longer write them for a connection that
-- is in the WRONG state, which is what "tokens erased" on a healthy grant was.
-- Binding to the transaction (`c.updated_at = now()`) would close this too
-- but cannot cover `unclaimed_revoke_failed`, whose state did not move; it is
-- left as a recorded follow-up (ADR-0174 section 4, residual risk).
--
-- Pinned to its EXACT definition by `security:readiness` and probed
-- behaviourally in a rolled-back transaction.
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
    )
  );
