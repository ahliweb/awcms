-- Issue #2437. The backfill of the revocations of sql/1330: what the database
-- still holds as revoked, so that a backup taken before this file can have them
-- repeated too. It runs again without adding a row.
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
    SELECT tenant_id, 'access_policy_revoked', id, revoked_at
    FROM awcms_access_policies
    WHERE tenant_id = v_tenant AND status = 'revoked'
    UNION ALL
    SELECT tenant_id, 'scope_assignment_revoked', id, revoked_at
    FROM awcms_business_scope_assignments
    WHERE tenant_id = v_tenant AND status = 'revoked'
    UNION ALL
    SELECT tenant_id, 'machine_credential_revoked', id, revoked_at
    FROM awcms_machine_credentials
    WHERE tenant_id = v_tenant AND revoked_at IS NOT NULL
    UNION ALL
    SELECT tenant_id, 'delegated_grant_revoked', id, revoked_at
    FROM awcms_delegated_access_grants
    WHERE tenant_id = v_tenant AND revoked_at IS NOT NULL
      AND (revoke_reason IS DISTINCT FROM 'expired'
           OR revoked_by_tenant_user_id IS NOT NULL)
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
