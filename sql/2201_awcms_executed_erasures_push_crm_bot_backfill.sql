-- Issue #2437. The backfill of sql/2200: the removed push subscriptions, CRM
-- follow-up stops and revoked bot endpoints known now, so that a backup taken
-- before this file can have them repeated too. Each entry has the time of its
-- stop, as the trigger would have given it. It runs again without adding a row.
-- A moved subscription is read from the audit log. A subscription the purge has
-- already deleted is not known any more. Nothing older than the 400 days the
-- ledger keeps (data_lifecycle.executed_erasures) is listed.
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
    SELECT v_tenant, 'push_subscription_removed', id, updated_at
    FROM awcms_push_subscriptions
    WHERE tenant_id = v_tenant AND status = 'disabled'
      AND updated_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;

    INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
    SELECT v_tenant, 'push_subscription_removed', s.id, a.created_at
    FROM awcms_audit_events a
    JOIN awcms_push_subscriptions s
      ON s.tenant_id = a.tenant_id AND s.id::text = a.resource_id
    WHERE a.tenant_id = v_tenant AND a.resource_type = 'push_subscription'
      AND a.module_key = 'push_delivery' AND a.action = 'subscription.transfer'
      AND a.created_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;

    INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
    SELECT v_tenant,
           CASE WHEN kind = 'reply_received' THEN 'crm_follow_up_reply_stopped'
                ELSE 'crm_follow_up_stopped' END,
           lead_id, recorded_at
    FROM awcms_crm_follow_up_stop_signals
    WHERE tenant_id = v_tenant AND recorded_at > now() - interval '400 days'
      AND (source <> 'inbound_event'
           OR (kind = 'reply_received'
               AND awcms_crm_follow_up_lead_has_rule_task(tenant_id, lead_id)
               AND NOT awcms_crm_follow_up_reply_precedes_cadence(
                     tenant_id, lead_id, source_event_sequence)))
    ON CONFLICT DO NOTHING;

    INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
    SELECT v_tenant, 'telegram_bot_endpoint_revoked', id, revoked_at
    FROM awcms_telegram_engagement_endpoints
    WHERE tenant_id = v_tenant AND revoked_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
