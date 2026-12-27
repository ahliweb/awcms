-- Issue #1698: the permission of `POST /api/v1/tenants/{id}/end-service`.
--
-- Platform-scoped like suspend and restore (sql/092): it changes another
-- party's state, and it starts the clock of that party's retention period.

INSERT INTO awcms_permissions (module_key, activity_code, action, description, scope)
VALUES
  ('tenant_admin', 'tenant_lifecycle', 'retire',
   'End a tenant''s service: stop serving it and record the date its retention period counts from', 'platform')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The SETUP tenant's `owner` role, the pattern of sql/092.
INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
FROM awcms_setup_state s
JOIN awcms_roles r
  ON r.tenant_id = s.tenant_id AND r.role_code = 'owner' AND r.deleted_at IS NULL
JOIN awcms_permissions p
  ON p.module_key = 'tenant_admin'
 AND p.activity_code = 'tenant_lifecycle'
 AND p.action = 'retire'
WHERE NOT EXISTS (
  SELECT 1 FROM awcms_role_permissions rp
  WHERE rp.tenant_id = r.tenant_id AND rp.role_id = r.id AND rp.permission_id = p.id
);
