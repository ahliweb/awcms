-- ADR-0088: a session keeps the origin of the sign-in that started it, also
-- when a second factor completes that sign-in in a later request.
--
-- `awcms_mfa_challenges.origin_auth` records that origin on a login challenge,
-- and `POST /auth/mfa/totp/verify` writes it into the session:
--
--   * 'password' - a verified password (`/auth/login`, `/auth/session/tenant`).
--   * 'sso'      - the single sign-on callback; not switchable.
--   * 'switch'   - `POST /auth/session/switch`.
--
-- NULL (a challenge written without an origin, or an enrollment grant, which
-- has `enrollment_origin`) yields a session that cannot switch tenants.
-- Challenges live for minutes, so there is nothing to backfill.
--
-- One nullable column and one CHECK. Grants on the table are unchanged.

ALTER TABLE awcms_mfa_challenges
  ADD COLUMN IF NOT EXISTS origin_auth text;

ALTER TABLE awcms_mfa_challenges
  DROP CONSTRAINT IF EXISTS awcms_mfa_challenges_origin_auth_check;

ALTER TABLE awcms_mfa_challenges
  ADD CONSTRAINT awcms_mfa_challenges_origin_auth_check
  CHECK (origin_auth IS NULL OR origin_auth IN ('password', 'sso', 'switch'));

COMMENT ON COLUMN awcms_mfa_challenges.origin_auth IS
  'ADR-0088. Sign-in method that created a login challenge; copied to the session. NULL yields a session that cannot switch tenants.';
