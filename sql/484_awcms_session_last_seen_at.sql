-- Session inactivity timeout (#1642, S4 of #1531).
--
-- Sessions had an absolute lifetime only (`expires_at`, AUTH_SESSION_TTL_MIN)
-- and no inactivity bound. NIST SP 800-63B-4 says an AAL2 session SHOULD end
-- after at most one hour of inactivity. `last_seen_at` is the activity stamp
-- the bound is measured from:
--
-- * written by `resolveActiveSession` (the session read every guarded request
--   pays for) at most once per minute, with the DATABASE clock, so the stamp
--   and the check that reads it share one clock;
-- * read by every live-session reader through the shared
--   `sessionCredentialCurrent` fragment, which refuses a row whose
--   `last_seen_at` is older than the idle bound for its `assurance_level`
--   (AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN / _AAL2_MIN). Nothing is cached.
--
-- ## NOT NULL DEFAULT now(), and no backfill UPDATE
--
-- `now()` is STABLE, so PostgreSQL evaluates the default ONCE for this ALTER
-- and stores it as the column's "missing" value: every existing row reads the
-- migration instant, with no table rewrite and no DML against a FORCE RLS
-- table. That is the intended backfill — a session that was live at deploy
-- starts its idle clock at deploy instead of being judged against an
-- activity history that was never recorded (reading `issued_at` would end
-- every aal2 session older than an hour at the moment of deploy). New rows
-- take their own INSERT instant, so neither INSERT site has to name the
-- column to be correct.

BEGIN;

ALTER TABLE awcms_sessions
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now();

COMMENT ON COLUMN awcms_sessions.last_seen_at IS
  '#1642: activity stamp for the inactivity timeout. Written at most once per minute by resolveActiveSession with the database clock; every live-session reader refuses a row older than the idle bound for its assurance_level (sessionCredentialCurrent). Defaults to the insert instant; rows that predate sql/484 read the migration instant.';

COMMIT;
