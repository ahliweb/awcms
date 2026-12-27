-- Issue #2404. The backfill of the ledger of sql/1180: what the database still
-- knows was erased. Apart from sql/1180 so that the locks its triggers need are
-- not held while this reads. It runs again without adding a row.
--
-- A WhatsApp recipient erased before the ledger left only an audit row, with no
-- hash: it is listed to be repeated by hand. The audit read names
-- `resource_type`, which `awcms_audit_events_tenant_resource_idx` serves.
--
-- The source tables are FORCE RLS, so each tenant is taken in turn (the sql/960
-- pattern).
DO $$
DECLARE
  v_tenant uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);

    INSERT INTO awcms_executed_erasures
      (tenant_id, kind, target_id, scope, subject_tenant_user_id, executed_at)
    SELECT tenant_id, 'subject_request', id, scope, subject_tenant_user_id,
           COALESCE(completed_at, updated_at)
    FROM awcms_subject_requests
    WHERE tenant_id = v_tenant AND request_type = 'erasure'
      AND status = 'completed'
    UNION ALL
    SELECT tenant_id, 'crm_lead', id, NULL, NULL, anonymized_at
    FROM awcms_crm_leads
    WHERE tenant_id = v_tenant AND status = 'anonymized'
    UNION ALL
    SELECT tenant_id, 'form_submission', id, NULL, NULL, withdrawn_at
    FROM awcms_engagement_submissions
    WHERE tenant_id = v_tenant AND status = 'withdrawn'
    UNION ALL
    SELECT tenant_id, 'telegram_contact', id, NULL, NULL, ended_at
    FROM awcms_telegram_engagement_contacts
    WHERE tenant_id = v_tenant AND state = 'ended'
    UNION ALL
    SELECT tenant_id, 'crm_lead_note', id, NULL, NULL, erased_at
    FROM awcms_crm_lead_notes
    WHERE tenant_id = v_tenant AND erase_reason = 'deleted'
    ON CONFLICT DO NOTHING;

    -- No record id to conflict on, so a second run is kept out by the time.
    INSERT INTO awcms_executed_erasures (tenant_id, kind, executed_at)
    SELECT a.tenant_id, 'whatsapp_recipient', a.created_at
    FROM awcms_audit_events a
    WHERE a.tenant_id = v_tenant AND a.resource_type = 'whatsapp_recipient'
      AND a.module_key = 'whatsapp_delivery' AND a.action = 'recipient_erased'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_executed_erasures e
        WHERE e.tenant_id = a.tenant_id AND e.kind = 'whatsapp_recipient'
          AND e.executed_at = a.created_at
      );
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
