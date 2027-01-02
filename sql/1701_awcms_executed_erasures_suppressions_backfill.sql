-- Issue #2437. The backfill of sql/1700: what is on a suppression list now, so
-- that a backup taken before this file can have it put back too. Each entry has
-- the id and time of its row, as the trigger would have given it. It runs again
-- without adding a row. Only keyed hashes are listed. Nothing older than the 400 days the ledger keeps
-- (data_lifecycle.executed_erasures) is listed: no backup from before it is left.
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

    INSERT INTO awcms_executed_erasures
      (tenant_id, kind, target_id, recipient_hashes, executed_at)
    SELECT tenant_id,
           CASE WHEN source = 'operator' AND reason <> 'unsubscribed'
                THEN 'email_suppressed_all'
                ELSE 'email_suppressed_except_security' END,
           id, recipient_hash, created_at
    FROM awcms_email_suppression_list
    WHERE tenant_id = v_tenant AND created_at > now() - interval '400 days'
      AND recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'
    ON CONFLICT DO NOTHING;

    INSERT INTO awcms_executed_erasures
      (tenant_id, kind, target_id, recipient_hashes, executed_at)
    SELECT tenant_id,
           CASE WHEN reason = 'hard_failure'
                THEN 'whatsapp_suppressed_all'
                ELSE 'whatsapp_suppressed_except_security' END,
           id, recipient_hash, created_at
    FROM awcms_whatsapp_suppressions
    WHERE tenant_id = v_tenant AND created_at > now() - interval '400 days'
      AND recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
