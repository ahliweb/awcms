-- crm_leads -- permissions of the lead notes (Issue #1677). Default-deny and
-- separately grantable from the lead permissions: a person may read a lead
-- without reading the free text colleagues wrote about it. Each is ENFORCED by
-- a route added in the same change (the seed-gap trap in AGENTS.md); visibility
-- still follows the business scope of the lead's pipeline (ADR-0181).
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'notes', 'read',
   'Read the free-text staff notes of the leads the caller may see'),
  ('crm_leads', 'notes', 'create',
   'Add a free-text staff note to an open lead the caller may see (audited; the text is never in the audit row)'),
  ('crm_leads', 'notes', 'delete',
   'Erase a staff note: the text is removed for good and a tombstone remains (audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
