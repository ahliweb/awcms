-- end-restored-access.sql (Issue #2437, ADR-0207)
--
-- A restore brings back sessions, links and short-lived codes that were ended or
-- used after the backup was made. This ends the ones listed below that are still
-- usable, in every tenant. MFA recovery codes are not among them (ADR-0207). It only takes access away, so it needs
-- no list of what happened after the backup, and a second run changes nothing.
--
-- `restore-postgres.sh --target` runs it after `pg_restore`. After a physical
-- restore or a manual `pg_restore`, run it before the application serves anybody:
--
--   psql --host=<host> --username=<owner role> --dbname=<database> \
--     --set=ON_ERROR_STOP=1 --file=end-restored-access.sql
--
-- Give the password in PGPASSWORD or ~/.pgpass, not in a URL on the command
-- line, where `ps` shows it.
--
-- Run it as the database owner or a superuser. The tables are under FORCE ROW
-- LEVEL SECURITY, so it works one tenant at a time. A backup taken before a
-- table existed restores without that table, which is why each one is looked up.

DO $do$
DECLARE
  tenant record;
  changed integer;
  ended jsonb;
  totals jsonb := jsonb_build_object(
    'sessions', 0,
    'passwordResetLinks', 0,
    'invitations', 0,
    'handoffCodes', 0,
    'mfaChallenges', 0,
    'telegramLinkCodes', 0,
    'omesEnrollmentChallenges', 0
  );
  kind text;
BEGIN
  IF to_regclass('public.awcms_tenants') IS NULL THEN
    RAISE EXCEPTION 'this is not an AWCMS database: awcms_tenants is missing';
  END IF;

  FOR tenant IN SELECT id FROM public.awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', tenant.id::text, true);
    ended := '{}'::jsonb;

    IF to_regclass('public.awcms_sessions') IS NOT NULL THEN
      UPDATE public.awcms_sessions SET revoked_at = now()
      WHERE tenant_id = tenant.id AND revoked_at IS NULL AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('sessions', changed);
    END IF;

    IF to_regclass('public.awcms_password_reset_tokens') IS NOT NULL THEN
      UPDATE public.awcms_password_reset_tokens SET used_at = now()
      WHERE tenant_id = tenant.id AND used_at IS NULL AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('passwordResetLinks', changed);
    END IF;

    IF to_regclass('public.awcms_invitations') IS NOT NULL THEN
      UPDATE public.awcms_invitations
      SET status = 'revoked', revoked_at = now(),
          revoke_reason = 'database_restore', updated_at = now()
      WHERE tenant_id = tenant.id AND status = 'pending' AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('invitations', changed);
    END IF;

    IF to_regclass('public.awcms_session_handoff_codes') IS NOT NULL THEN
      UPDATE public.awcms_session_handoff_codes SET redeemed_at = now()
      WHERE tenant_id = tenant.id AND redeemed_at IS NULL AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('handoffCodes', changed);
    END IF;

    IF to_regclass('public.awcms_mfa_challenges') IS NOT NULL THEN
      UPDATE public.awcms_mfa_challenges SET consumed_at = now()
      WHERE tenant_id = tenant.id AND consumed_at IS NULL AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('mfaChallenges', changed);
    END IF;

    IF to_regclass('public.awcms_telegram_link_codes') IS NOT NULL THEN
      UPDATE public.awcms_telegram_link_codes SET invalidated_at = now()
      WHERE tenant_id = tenant.id AND consumed_at IS NULL
        AND invalidated_at IS NULL AND expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('telegramLinkCodes', changed);
    END IF;

    -- `challenge_expires_at` is newer than the table, so it is the column that
    -- is looked up.
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute
      WHERE attrelid = to_regclass('public.awcms_omes_enrollments')
        AND attname = 'challenge_expires_at' AND NOT attisdropped
    ) THEN
      UPDATE public.awcms_omes_enrollments
      SET status = 'expired', updated_at = now()
      WHERE tenant_id = tenant.id AND status = 'pending'
        AND challenge_expires_at > now();
      GET DIAGNOSTICS changed = ROW_COUNT;
      ended := ended || jsonb_build_object('omesEnrollmentChallenges', changed);
    END IF;

    FOR kind IN SELECT jsonb_object_keys(ended) LOOP
      totals := jsonb_set(
        totals,
        ARRAY[kind],
        to_jsonb((totals ->> kind)::integer + (ended ->> kind)::integer)
      );
    END LOOP;

    IF to_regclass('public.awcms_audit_events') IS NOT NULL
       AND EXISTS (SELECT 1 FROM jsonb_each_text(ended) WHERE value <> '0') THEN
      INSERT INTO public.awcms_audit_events
        (tenant_id, module_key, action, resource_type, severity, message,
         attributes)
      VALUES
        (tenant.id, 'identity_access', 'restore.access_ended', 'session',
         'warning', 'Sessions, links and codes of a restored database were ended.',
         ended);
    END IF;
  END LOOP;

  PERFORM set_config('awcms.restored_access_ended', totals::text, false);
END
$do$;

SELECT current_setting('awcms.restored_access_ended');
