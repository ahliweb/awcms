-- Issue #2437 (ADR-0209). After a restore, a person whose second factor changed
-- after the backup enrolls a new one before the next sign-in (owner decision of
-- 31 December 2026).
--
-- `erasures:replay` sets the mark when it takes the restored factor away. While
-- it is set, sign-in answers with an enrollment grant instead of a session,
-- whatever the tenant's MFA policy says, and also for single sign-on. Only the
-- activation of a new factor clears it. A time and no secret.
--
-- The grant of a single sign-on gets its own origin: such an account may have no
-- password to re-authenticate with, and the session that follows the enrollment
-- must stay an `sso` session (not switchable to another tenant).
--
-- One nullable column and one widened CHECK. `awcms_app` already holds SELECT
-- and UPDATE on `awcms_principals` (sql/112).

ALTER TABLE awcms_principals
  ADD COLUMN IF NOT EXISTS mfa_reenrollment_required_at timestamptz;

COMMENT ON COLUMN awcms_principals.mfa_reenrollment_required_at IS
  'ADR-0209. Set by erasures:replay when the second factor changed after the restored backup; cleared when a new factor is activated. While set, no session is issued at sign-in.';

ALTER TABLE awcms_mfa_challenges
  DROP CONSTRAINT IF EXISTS awcms_mfa_challenges_enrollment_origin_check;

ALTER TABLE awcms_mfa_challenges
  ADD CONSTRAINT awcms_mfa_challenges_enrollment_origin_check
  CHECK (enrollment_origin IS NULL OR enrollment_origin IN ('login', 'switch', 'sso'));
