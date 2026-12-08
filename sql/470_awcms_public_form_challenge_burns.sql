-- Shared single-use burn ledger for the public-form challenge seam (Issue #1524,
-- follow-up of #1353).
--
-- ## What was wrong
--
-- `enforcePublicFormCaptcha` burns a presented challenge token per PROCESS: a
-- Map bounded to 10 000 entries and 15 minutes. With several web replicas a
-- replayed token can reach the provider's verifier once per replica. Turnstile's
-- own `siteverify` is single-use at Cloudflare, so it is safe today; a provider
-- WITHOUT its own single-use guarantee (a self-hosted arithmetic challenge) is
-- replayable across replicas.
--
-- ## What this is
--
-- One row per burned token: the SHA-256 hex of (provider key, challenge id,
-- token), computed by the seam, so neither a token nor an answer ever reaches
-- the database. A provider that declares `sharedBurnLedger: true` has every
-- presented token CLAIMED here, with one `INSERT ... ON CONFLICT DO NOTHING`,
-- BEFORE its verifier is asked; a claim that inserts nothing is a replay and is
-- refused without reaching the verifier. The per-process burn stays in front as
-- the cheap first filter.
--
-- ## Global on purpose
--
-- No `tenant_id`, no RLS: the burn key is independent of form and tenant by
-- design ("a token spent on one form is spent on every form"), the tenant is
-- often not yet resolved on a pre-session path, and a row holds nothing about a
-- person or a tenant, only a hash. It is therefore registered as an RLS-free
-- table in `security:readiness` (`GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`), with the
-- privileges below pinned exactly.
--
-- ## The writer cannot choose the window, and cannot un-burn
--
-- `awcms_app` (the web role) holds SELECT, INSERT and DELETE, and no UPDATE.
-- SELECT is required by `ON CONFLICT`, not merely for reads.
--
-- * `burned_at` and `expires_at` are set by a BEFORE INSERT trigger from the
--   database clock, so a caller cannot insert a row that is already expired (and
--   so immediately sweepable) or one that lives for ever.
-- * DELETE exists so the seam can sweep, and a BEFORE DELETE trigger refuses to
--   delete a row that has not yet expired, so the role that writes burns cannot
--   un-burn a live one (which would re-open a replay window). Superusers
--   (maintenance, tests) are exempt.
--
-- ## Bounded
--
-- Every successful claim is followed by a bounded sweep of rows past their
-- expiry (oldest first, a batch larger than the one row a claim adds), so the
-- table cannot outgrow its live window by more than a batch, with no cron job to
-- schedule or forget. The sweep takes no locking clause (`FOR UPDATE` needs the
-- UPDATE privilege the writing role deliberately lacks). Its size on top of that is
-- bounded by each route's own rate limit, which runs before the seam.
-- `idx ... (expires_at)` serves the sweep.
--
-- Idempotent.
BEGIN;

CREATE TABLE IF NOT EXISTS awcms_public_form_challenge_burns (
  burn_hash text PRIMARY KEY,
  burned_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  CONSTRAINT awcms_public_form_challenge_burns_hash_check
    CHECK (burn_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT awcms_public_form_challenge_burns_window_check
    CHECK (expires_at > burned_at)
);

CREATE INDEX IF NOT EXISTS awcms_public_form_challenge_burns_expires_idx
  ON awcms_public_form_challenge_burns (expires_at);

COMMENT ON TABLE awcms_public_form_challenge_burns IS
  'Issue #1524 / #1353 - one row per burned public-form challenge token (SHA-256 of provider key, challenge id and token, never the token). Global (no tenant, no RLS): holds nothing about a person or tenant. Claimed with INSERT ... ON CONFLICT DO NOTHING before the provider verifier is asked; swept past expires_at by the seam in bounded batches.';

CREATE OR REPLACE FUNCTION awcms_public_form_challenge_burns_window()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- The window is the database's, not the writer's.
  NEW.burned_at := now();
  NEW.expires_at := now() + interval '15 minutes';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_public_form_challenge_burns_window
  ON awcms_public_form_challenge_burns;
CREATE TRIGGER awcms_public_form_challenge_burns_window
  BEFORE INSERT ON awcms_public_form_challenge_burns
  FOR EACH ROW
  EXECUTE FUNCTION awcms_public_form_challenge_burns_window();

CREATE OR REPLACE FUNCTION awcms_public_form_challenge_burns_no_live_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Only a row past its expiry may be deleted, by anyone who is not a
  -- superuser: a role that can write burns must not be able to un-burn one.
  IF OLD.expires_at > now()
     AND NOT EXISTS (
       SELECT 1 FROM pg_roles r
        WHERE r.rolname IN (session_user, current_user) AND r.rolsuper
     ) THEN
    RAISE EXCEPTION 'a live challenge burn cannot be deleted before it expires'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS awcms_public_form_challenge_burns_no_live_delete
  ON awcms_public_form_challenge_burns;
CREATE TRIGGER awcms_public_form_challenge_burns_no_live_delete
  BEFORE DELETE ON awcms_public_form_challenge_burns
  FOR EACH ROW
  EXECUTE FUNCTION awcms_public_form_challenge_burns_no_live_delete();

-- sql/019's default privileges grant `awcms_app` every verb on a new table.
-- Revoke, then grant exactly what the seam does: claim (SELECT for ON CONFLICT,
-- INSERT) and sweep (DELETE, guarded by the trigger above). No UPDATE.
REVOKE ALL ON awcms_public_form_challenge_burns FROM awcms_app;
GRANT SELECT, INSERT, DELETE ON awcms_public_form_challenge_burns TO awcms_app;

COMMIT;
