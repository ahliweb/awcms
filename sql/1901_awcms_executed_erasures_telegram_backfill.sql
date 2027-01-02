-- Issue #2437. The backfill of sql/1900: the Telegram opt-outs and ended
-- bindings in force now, so that a backup taken before this file can have them
-- repeated too. Each entry has the time of its stop, as the trigger would have
-- given it. It runs again without adding a row. A purpose is listed only when its
-- latest consent fact is an opt-out. Nothing older than the 400 days the ledger
-- keeps (data_lifecycle.executed_erasures) is listed: no backup from before it is
-- left.
--
-- The source tables are FORCE RLS, so each tenant is taken in turn (the sql/1181
-- pattern).
DO $$
DECLARE
  v_tenant uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);

    INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
    SELECT v_tenant,
           CASE purpose
             WHEN 'support' THEN 'telegram_support_consent_withdrawn'
             WHEN 'transactional' THEN 'telegram_transactional_consent_withdrawn'
             ELSE 'telegram_marketing_consent_withdrawn'
           END,
           contact_id, recorded_at
    FROM (
      SELECT DISTINCT ON (contact_id, purpose)
             contact_id, purpose, action, recorded_at
      FROM awcms_telegram_engagement_consents
      WHERE tenant_id = v_tenant
      ORDER BY contact_id, purpose, evidence_seq DESC
    ) latest
    WHERE action = 'opt_out' AND recorded_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;

    INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
    SELECT v_tenant, 'telegram_binding_ended', id, revoked_at
    FROM awcms_telegram_bindings
    WHERE tenant_id = v_tenant AND revoked_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
