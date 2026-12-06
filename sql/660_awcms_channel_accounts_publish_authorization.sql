-- channel_accounts -- the explicit "may publish" marker of a Telegram bot
-- (Issue #1712, owner decision of 2 December 2026 on ADR-0180, option (b) of
-- audit LOW-2; follow-up of Issue #1157 / sql/570). Forward-only: sql/318,
-- sql/320, sql/398 and sql/570 are applied and are NOT edited.
--
-- ## Why
--
-- sql/570 lets the social dispatcher (`awcms_social_dispatch`) decrypt the bot
-- token of ANY connected Telegram bot that is the parent of a live channel. A
-- bot that is also used for customer conversations (telegram_engagement) is
-- then exposed to a compromised `social-publishing:dispatch`. The marker closes
-- that: a bot's token is readable by the dispatcher ONLY after a person holding
-- `channel_accounts.publish_authorizations.configure` (high-risk, audited at
-- `warning`, `Idempotency-Key`) said, for that bot, "channels may borrow this
-- token to publish". The default is the closed one. sql/661 makes the dispatcher
-- policies and the verification function depend on it.
--
-- ## What this migration does
--
--   * two columns on `awcms_channel_accounts`:
--       `publish_authorized` boolean NOT NULL DEFAULT false,
--       `publish_authorized_at` timestamptz (when it was set; the person is in
--       the audit row, not here, so no foreign key to a person is added);
--   * a CHECK: the instant is present exactly when the marker is;
--   * a BEFORE INSERT OR UPDATE guard that (a) refuses CREATING an account
--     already marked, unless the session is a superuser (the readiness probes
--     and an operator seed marked rows; the application's role creates every
--     account unmarked and raises the marker later, through the audited route),
--     (b) refuses raising the marker on anything but a `connected` Telegram bot
--     with a bot token, (c) CLEARS it whenever the account becomes terminal
--     (`revoked`, `disabled`, `deleted`, or soft-deleted) so a re-enabled or
--     restored bot must be authorised again by a person, and (d) CLEARS it
--     whenever the credential reference (`secret_id`) changes, whoever wrote
--     the change: the person authorised THAT token. (The shape rule is the
--     guard's, not a CHECK, on purpose: the row policies of sql/661 test
--     provider, kind and auth mode themselves and `security:readiness` seeds
--     mis-shaped marked rows, as a superuser, to prove it.)
--   * the permission `channel_accounts.publish_authorizations.configure`;
--   * `SELECT (publish_authorized)` for the two roles whose row policies and
--     verification function must read it. NO role but the application's gets a
--     write on the marker: the dispatcher holds no UPDATE on the account table
--     at all (sql/426), and the credential-report role's UPDATE list
--     (status, status_reason, updated_at, version, connected_at) does not
--     include it. `security:readiness` pins both.
--
-- Every row that exists when this runs keeps the closed default: the marker is
-- never inferred. The connector ships OFF (`SOCIAL_PUBLISHING_TELEGRAM_ENABLED`),
-- so no live tenant depends on the old behaviour.
--
-- Same limitation as every permission-seed migration: this extends the GLOBAL
-- catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.

ALTER TABLE awcms_channel_accounts
  ADD COLUMN IF NOT EXISTS publish_authorized boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS publish_authorized_at timestamptz;

ALTER TABLE awcms_channel_accounts
  ADD CONSTRAINT awcms_channel_accounts_publish_authorized_at_check
  CHECK (publish_authorized = (publish_authorized_at IS NOT NULL));

COMMENT ON COLUMN awcms_channel_accounts.publish_authorized IS
  'Issue #1712 (ADR-0180 option b). Whether a person authorised channels to borrow THIS Telegram bot''s token to publish. Default false (closed). Raised only through channel_accounts.publish_authorizations.configure (audited at warning) on a connected bot; cleared by the guard trigger whenever the account becomes revoked, disabled or deleted. The social dispatcher''s row policies and the verification function require it (sql/661).';

COMMENT ON COLUMN awcms_channel_accounts.publish_authorized_at IS
  'Issue #1712. When publish_authorized was raised; NULL exactly when it is false (CHECK). The person is in the audit row, not here.';

CREATE OR REPLACE FUNCTION awcms_channel_accounts_publish_authorization_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- An account is never CREATED already authorised by a role that is not a
  -- superuser: the application writes the marker only through the audited
  -- route, as an UPDATE of a connected bot. Without this an INSERT bypassed
  -- every rule below (a pending bot, a Page of another provider, no person).
  IF TG_OP = 'INSERT' THEN
    IF NEW.publish_authorized
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolsuper) THEN
      RAISE EXCEPTION 'a channel account is never created already authorised to publish'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  -- The person authorised THAT token: a credential reference that changed (a
  -- token swapped in, or taken away) carries no authorisation, whichever code
  -- wrote it.
  IF NEW.publish_authorized
     AND NEW.secret_id IS DISTINCT FROM OLD.secret_id THEN
    NEW.publish_authorized := false;
    NEW.publish_authorized_at := NULL;
  END IF;

  -- A terminal account carries no authorisation: reviving it (re-enabling a
  -- disabled bot, restoring a deleted one) is a new decision for a person.
  IF NEW.publish_authorized
     AND (
       NEW.deleted_at IS NOT NULL
       OR NEW.status IN ('revoked', 'disabled', 'deleted')
     ) THEN
    NEW.publish_authorized := false;
    NEW.publish_authorized_at := NULL;
  END IF;

  -- Raising it is allowed on a connected Telegram bot only: the person
  -- authorises a token that is in use, not one that is pending, degraded or
  -- retired, and not an account of another provider or kind.
  IF NEW.publish_authorized
     AND NOT OLD.publish_authorized
     AND (
       NEW.status IS DISTINCT FROM 'connected'
       OR NEW.provider IS DISTINCT FROM 'telegram'
       OR NEW.account_kind IS DISTINCT FROM 'bot'
       OR NEW.auth_mode IS DISTINCT FROM 'bot_token'
     ) THEN
    RAISE EXCEPTION 'only a connected Telegram bot can be authorised to publish'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_channel_accounts_publish_authorization_guard() IS
  'Issue #1712. BEFORE INSERT OR UPDATE guard of awcms_channel_accounts: refuses creating an account already authorised to publish unless the session is a superuser (23514), clears the publish authorisation when the credential reference changes or the account becomes revoked, disabled or deleted, and refuses raising it on anything but a connected Telegram bot (23514). SECURITY INVOKER, pinned search_path; pinned by security:readiness.';

CREATE TRIGGER awcms_channel_accounts_publish_authorization_guard
  BEFORE INSERT OR UPDATE ON awcms_channel_accounts
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_accounts_publish_authorization_guard();

-- The two roles that must READ the marker: the dispatcher (its row policies,
-- sql/661) and the owner of the verification function (its join). Neither gets
-- a write: see the header.
GRANT SELECT (publish_authorized) ON awcms_channel_accounts
  TO awcms_social_dispatch, awcms_social_credential_report;

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('channel_accounts', 'publish_authorizations', 'configure',
   'Authorise (or withdraw the authorisation of) a connected Telegram bot to let its publishing channels borrow its token; the social publishing dispatcher can decrypt only the token of a bot that carries this marker (high-risk, step-up, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
