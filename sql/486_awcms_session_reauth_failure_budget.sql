-- Per-session failure budget for the current-password check (#1641, owner
-- decision 2026-12-01, option A).
--
-- `verifyCurrentPassword` (self-service password change, MFA enrolment
-- re-authentication) used to count a wrong password toward the GLOBAL login
-- lockout. That let anyone who knows an address fill the person's login
-- counter so that their own next typo, from their own session, locked them
-- out everywhere; and a stolen session could guess at the password it did not
-- come with at the login lockout's pace.
--
-- The check now has its own budget, per SESSION: `reauth_failed_count` counts
-- wrong current passwords presented by this session. When it reaches
-- AUTH_REAUTH_MAX_FAILURES_PER_SESSION (default 3) the session is revoked and
-- the person's credential epoch is advanced (every other session, every
-- tenant). A correct password resets it. The login counter is not touched.
--
-- NOT NULL DEFAULT 0 is a constant default: no table rewrite, no DML against
-- the FORCE RLS table. Bounded by CHECK so no writer can store a negative or
-- absurd value.

BEGIN;

ALTER TABLE awcms_sessions
  ADD COLUMN IF NOT EXISTS reauth_failed_count integer NOT NULL DEFAULT 0;

ALTER TABLE awcms_sessions
  DROP CONSTRAINT IF EXISTS awcms_sessions_reauth_failed_count_check;
ALTER TABLE awcms_sessions
  ADD CONSTRAINT awcms_sessions_reauth_failed_count_check
  CHECK (reauth_failed_count BETWEEN 0 AND 100);

COMMENT ON COLUMN awcms_sessions.reauth_failed_count IS
  '#1641: wrong current passwords presented by this session to verifyCurrentPassword. At AUTH_REAUTH_MAX_FAILURES_PER_SESSION (default 3, 1-10) the session is revoked and the principal credential epoch advanced; a correct password resets it. Independent of the login lockout counter.';

COMMIT;
