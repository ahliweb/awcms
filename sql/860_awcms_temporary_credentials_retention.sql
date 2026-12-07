-- identity_access -- retention of the four "temporary credential" tables
-- (Issue #1833, sub-issue of epic #1397; owner decision of 6 December 2026,
-- class "Kredensial sementara": delete 30 days AFTER EXPIRY). Forward-only;
-- `sql/004`, `sql/024`, `sql/025` and `sql/088` are applied and are NOT edited.
--
-- ## What this adds
--
-- The four tables are purged by the existing generic `data_lifecycle` engine
-- (`bun run data-lifecycle:archive-purge`, which runs as `awcms_worker`), now
-- that each has a `generic` descriptor on `expires_at`:
--
--   awcms_sessions               sessions (the login credential's own row)
--   awcms_mfa_challenges         MFA login and enrollment challenges
--   awcms_session_handoff_codes  one-time BFF handoff codes (TTL <= 1 minute)
--   awcms_oidc_auth_requests     OIDC authorization requests (state, nonce, PKCE)
--
-- This migration adds only what the DATABASE must say about the worker:
--
--   1. The engine's cursor path: an index on (tenant_id, expires_at) for the
--      three tables that lack one (`sql/088` already made the handoff one).
--   2. The worker's grant: DELETE, plus SELECT on exactly the three columns the
--      engine reads (the key, the tenant and the cursor), NEVER a credential
--      column (`token_hash`, `challenge_token_hash`, `code_hash`, `state_hash`,
--      `nonce`, `code_verifier`). No INSERT and no UPDATE: a worker able to
--      write here could mint a session or un-consume a challenge.
--   3. A RESTRICTIVE per-row DELETE floor for the worker, below.
--
-- ## Why the cursor is `expires_at`, and what that means for a revoked session
--
-- The owner's rule is "30 days after expiry". `expires_at` is NOT NULL on all
-- four tables, is set once at INSERT and is never updated by any code path, and
-- the worker cannot write it (no UPDATE grant), so a floor that rests on it
-- cannot be defeated by the role it restricts.
--
-- A session that was REVOKED before it expired (logout, password change, "end
-- all sessions") is not purged at `revoked_at + 30 days` but at `expires_at +
-- 30 days`. That is deliberate: `revoked_at` is not a stable age (several code
-- paths set it, and a later revoke may overwrite it), and the delay is bounded by
-- the session lifetime (`AUTH_SESSION_TTL_MIN`, 120 minutes by default). The
-- row is dead from the moment it is revoked either way: every lookup rejects it
-- on `revoked_at IS NOT NULL`, so keeping it a little longer changes no
-- authentication outcome, and it is never removed EARLIER than the rule allows.
-- A consumed MFA challenge, a redeemed handoff code and a consumed OIDC request
-- follow the same reading: consumption does not start the 30 days, expiry does.
--
-- ## Nothing else depends on these rows
--
-- No foreign key anywhere references any of the four tables (checked against
-- the catalogue, not by reading the migrations): `awcms_session_handoff_codes
-- .issued_by_session_id` and `awcms_passkey_challenges.session_id` /
-- `.mfa_challenge_id` are soft references by design, and an expired reference is
-- exactly what a purge leaves behind. The tenant-isolation policy, FORCE ROW
-- LEVEL SECURITY and the app role's privileges are unchanged.
--
-- ## The floor rests on a column the worker cannot write
--
-- `awcms_worker` is bound to a RESTRICTIVE `FOR DELETE` policy on each table: it
-- may remove a row only when `expires_at` is more than 30 days in the past, on
-- the DATABASE clock, whatever the job asks. The engine's own cutoff uses the
-- same 30 days (the descriptors' `defaultRetentionDays`); the policy is what
-- still holds when the engine is bypassed (a compromised job, an injected
-- statement run as the worker under a tenant it chose). Without it that role
-- could end every live session of any tenant. `security:readiness` pins the four
-- policies by their exact canonical expression and then PROBES them as the
-- worker on back-dated rows in a rolled-back transaction.
--
-- Restrictive policies are ANDed with the permissive tenant-isolation policy, so
-- the worker is still confined to its tenant and a later PERMISSIVE policy cannot
-- widen the floor. `awcms_app` is not bound by it (it never deletes these rows
-- in code; revocation sets `revoked_at`).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.
--
-- ## Deploy note: the session index build blocks writers
--
-- The three CREATE INDEX statements cannot be CONCURRENTLY (the runner wraps
-- the file in one transaction, as sql/143 explains), so each takes a SHARE lock:
-- reads continue, but a login INSERT or a `last_seen_at`/`revoked_at` UPDATE on
-- `awcms_sessions` waits for the build. `awcms_sessions` has never been purged
-- before this migration, so it holds every session ever issued. Measured on a
-- local PostgreSQL 18: 400,000 rows in 190 ms; larger tables grow roughly
-- linearly (an extrapolation, not a measurement). Before deploying, run
-- `SELECT count(*) FROM awcms_sessions`; above about 10 million rows, deploy in
-- a quiet window. The runner's `lock_timeout` (5 s) makes the migration fail
-- fast, leaving the site up, when a long writer holds the table; re-run it.

-- 1. The engine's cursor path (WHERE tenant_id = ? AND expires_at < ?, oldest
--    first). `awcms_session_handoff_codes_expiry_idx` (sql/088) is already
--    exactly this.
CREATE INDEX IF NOT EXISTS awcms_sessions_tenant_expires_idx
  ON awcms_sessions (tenant_id, expires_at);

CREATE INDEX IF NOT EXISTS awcms_mfa_challenges_tenant_expires_idx
  ON awcms_mfa_challenges (tenant_id, expires_at);

CREATE INDEX IF NOT EXISTS awcms_oidc_auth_requests_tenant_expires_idx
  ON awcms_oidc_auth_requests (tenant_id, expires_at);

-- 2. The worker's grant: the key, the tenant and the cursor, and DELETE. The
--    REVOKE is a no-op today (the worker holds nothing on these tables, sql/304)
--    and makes the end state independent of what an earlier grant left behind.
REVOKE ALL ON awcms_sessions FROM awcms_worker;
REVOKE ALL ON awcms_mfa_challenges FROM awcms_worker;
REVOKE ALL ON awcms_session_handoff_codes FROM awcms_worker;
REVOKE ALL ON awcms_oidc_auth_requests FROM awcms_worker;

GRANT SELECT (id, tenant_id, expires_at) ON awcms_sessions TO awcms_worker;
GRANT DELETE ON awcms_sessions TO awcms_worker;

GRANT SELECT (id, tenant_id, expires_at) ON awcms_mfa_challenges TO awcms_worker;
GRANT DELETE ON awcms_mfa_challenges TO awcms_worker;

GRANT SELECT (id, tenant_id, expires_at)
  ON awcms_session_handoff_codes TO awcms_worker;
GRANT DELETE ON awcms_session_handoff_codes TO awcms_worker;

GRANT SELECT (id, tenant_id, expires_at)
  ON awcms_oidc_auth_requests TO awcms_worker;
GRANT DELETE ON awcms_oidc_auth_requests TO awcms_worker;

-- 3. The worker's DELETE, bounded per row: a credential row that expired less
--    than 30 days ago (or has not expired) is not the worker's to remove.
DROP POLICY IF EXISTS awcms_sessions_worker_retention_floor
  ON awcms_sessions;

CREATE POLICY awcms_sessions_worker_retention_floor
  ON awcms_sessions
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '30 days');

DROP POLICY IF EXISTS awcms_mfa_challenges_worker_retention_floor
  ON awcms_mfa_challenges;

CREATE POLICY awcms_mfa_challenges_worker_retention_floor
  ON awcms_mfa_challenges
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '30 days');

DROP POLICY IF EXISTS awcms_session_handoff_codes_worker_retention_floor
  ON awcms_session_handoff_codes;

CREATE POLICY awcms_session_handoff_codes_worker_retention_floor
  ON awcms_session_handoff_codes
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '30 days');

DROP POLICY IF EXISTS awcms_oidc_auth_requests_worker_retention_floor
  ON awcms_oidc_auth_requests;

CREATE POLICY awcms_oidc_auth_requests_worker_retention_floor
  ON awcms_oidc_auth_requests
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '30 days');
