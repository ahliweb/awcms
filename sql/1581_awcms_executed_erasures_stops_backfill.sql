-- Issue #2437. The backfill of the stops of sql/1580: what is still stopped now,
-- so that a backup taken before this file can have it repeated too. Each entry
-- has the time of its row, as the trigger would have given it. A stop that was
-- taken back or lifted is not listed. It runs again without adding a row.
--
-- A removed subscriber has no row any more, or an emptied one. A deletion is
-- read from its audit event, which has the time of the removal; a purged audit
-- event is a removal older than any backup. An emptied row is read as it is.
--
-- Nothing older than the 400 days the ledger keeps (data_lifecycle.executed_erasures)
-- is listed: no backup from before it is left.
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
      (tenant_id, kind, target_id, executed_at)
    SELECT stop.tenant_id, stop.kind, stop.target_id, stop.stopped_at
    FROM (
      SELECT tenant_id, 'newsletter_unsubscribed' AS kind, id AS target_id,
             COALESCE(unsubscribed_at, updated_at) AS stopped_at
      FROM awcms_newsletter_subscribers
      WHERE tenant_id = v_tenant AND status = 'unsubscribed'
      UNION ALL
      SELECT tenant_id, 'newsletter_suppressed', id, suppressed_at
      FROM awcms_newsletter_subscribers
      WHERE tenant_id = v_tenant AND status = 'suppressed'
      UNION ALL
      SELECT tenant_id, 'newsletter_removed', id, updated_at
      FROM awcms_newsletter_subscribers
      WHERE tenant_id = v_tenant AND email_hash IS NOT NULL
      UNION ALL
      SELECT tenant_id, 'newsletter_removed', resource_id::uuid, created_at
      FROM awcms_audit_events
      WHERE tenant_id = v_tenant
        AND module_key = 'newsletter'
        AND action = 'newsletter.subscriber.removed'
        AND attributes ->> 'statusBefore' IS DISTINCT FROM 'suppressed'
        AND resource_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      UNION ALL
      SELECT tenant_id, 'whatsapp_consent_withdrawn', id, withdrawn_at
      FROM awcms_whatsapp_consents
      WHERE tenant_id = v_tenant AND status = 'withdrawn'
      UNION ALL
      SELECT tenant_id, 'processing_restriction_requested', profile_id, created_at
      FROM awcms_processing_restrictions
      WHERE tenant_id = v_tenant AND status IN ('requested', 'applied')
      UNION ALL
      SELECT tenant_id, 'processing_restriction_applied', profile_id, decided_at
      FROM awcms_processing_restrictions
      WHERE tenant_id = v_tenant AND status = 'applied'
    ) AS stop
    WHERE stop.stopped_at > now() - interval '400 days'
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
