-- crm_leads -- the `extensions.configure` permission (Issue #1679). It governs
-- the tenant's declarations of typed lead extensions (declare, relabel,
-- archive) and nothing else: setting a value on a lead is `leads.update` and
-- reading values is `leads.read`, both still confined to the lead's business
-- scope (ADR-0181). Enforced by the routes of `/api/v1/crm-leads/extension-fields`
-- in the same change (the seed-gap trap in AGENTS.md).
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'extensions', 'configure',
   'Declare, relabel and archive the tenant''s typed lead extension fields (non-PII only; high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
