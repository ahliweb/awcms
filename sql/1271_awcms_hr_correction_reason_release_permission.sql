-- Issue #2407: the permission to declare that the reason of an attendance
-- correction may be carried by a data export (sql/1270). Owner decision of 30
-- December 2026: a permission of its own, required together with
-- `corrections.read`, so that reading reasons does not by itself allow
-- disclosing them.
--
-- The same key and description as the `permissions` array of
-- src/modules/hr-workforce/module.ts. `release` is a high-risk action.
--
-- Extends the global catalog only. No existing role gets it here. A tenant
-- created after this migration gives it to its owner role through the blanket
-- grant of `createTenantWithOwner`; a tenant that exists already does so with
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_workforce', 'corrections', 'release',
   'Declare that the reason of an attendance correction reveals nobody else, so the data export of the person it is about may carry it, and take such a declaration back — high-risk; needs corrections.read too')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
