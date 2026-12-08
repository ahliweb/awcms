-- crm_leads -- the `milestones.configure` permission (Issue #1680, ADR-0153
-- section 7). ADR-0153 named it from the start and `sql/343` left it unseeded
-- because no route enforced it; the routes of `/api/v1/crm-leads/milestone-types`
-- do now, so it is seeded in the same change (the seed-gap trap in AGENTS.md).
--
-- It governs the tenant's catalogue of milestone codes (create, relabel,
-- archive) and nothing else: recording a milestone on a lead is the lead permission
-- `crm_leads.leads.update`, and reading milestones is `crm_leads.leads.read`,
-- both still confined to the lead's business scope (ADR-0181).
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'milestones', 'configure',
   'Create, relabel and archive the tenant''s business milestone types: the codes a lead can be marked with (high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
