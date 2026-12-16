-- crm_leads -- the `leads.export` permission (Issue #1675, ADR-0153 section 4).
--
-- `GET /api/v1/crm-leads/leads/export` copies the tenant's live leads (ids,
-- stage, owner, first source kind, timestamps and MASKED contact points; never
-- the display name, a note or an extension value) into a CSV file, so it is its
-- own permission: `leads.read` does not carry it. Enforced by the route in the
-- same change (the permission-never-seeded trap in AGENTS.md).
--
-- Deliberately NOT granted to any existing role. Unlike sql/960 (which moved an
-- existing authority to a new key), an export is NEW authority: nobody could
-- export before, so nobody holds it until the tenant grants it. Fail-closed.
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill` to give its owner role the key.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'leads', 'export',
   'Export the live leads the caller may read as a CSV file (masked contact points only, formula-neutralised cells, at most 5,000 rows; high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
