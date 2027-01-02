-- ADR-0200 section 8 (Issue #2568): the permissions that create sync nodes and
-- issue and revoke their keys. `node_keys.create` also declares
-- `requiresMfaEnrolment` in `src/modules/sync-storage/module.ts` (ADR-0141);
-- `node_keys.revoke` does not, so that a revocation is not slowed down in an
-- incident. Nothing here grants a permission to a role: an existing tenant gets
-- them with `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('sync_storage', 'node_management', 'create',
   'Create a sync node that signs only with its own key'),
  ('sync_storage', 'node_keys', 'create',
   'Issue the signing key of a sync node, shown once, and set a node back to the shared secret — audited, high-risk'),
  ('sync_storage', 'node_keys', 'revoke',
   'Revoke the signing key of a sync node — audited')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
