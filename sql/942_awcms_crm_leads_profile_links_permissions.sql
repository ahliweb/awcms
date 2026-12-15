-- crm_leads -- permission catalogue for the lead-to-profile link (Issue #1678,
-- ADR-0153 section 5 and N2, owner decision O6). Each permission is ENFORCED by
-- a route added in the same change (the seed-gap trap in AGENTS.md):
--
--   profile_links.read     read the profile a lead is linked to (an id and the
--                          evidence facts, never a profile name)
--   profile_links.create   link a lead to a canonical profile after a human
--                          verified it (high-risk: identity linkage,
--                          `Idempotency-Key`, audited at warning)
--   profile_links.revoke   remove the link (high-risk, `Idempotency-Key`,
--                          audited at warning)
--
-- Tenant-scoped (the default `scope`), so a new tenant's `owner` role receives
-- them through `createTenantWithOwner`. A tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'profile_links', 'read',
   'Read which canonical profile a lead is linked to, with the evidence method and who linked it (ids only, never a profile name)'),
  ('crm_leads', 'profile_links', 'create',
   'Link a lead to a canonical profile after human verification, backed by a live contact link evidence row of the same lead (high-risk, audited at warning)'),
  ('crm_leads', 'profile_links', 'revoke',
   'Remove the link between a lead and a canonical profile (high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
