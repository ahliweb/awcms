-- contact_link_evidence -- permission catalogue (Issue #1500, ADR-0148 section 6).
--
-- Each permission below is ENFORCED by a route added in the same change (the
-- seed-gap trap in AGENTS.md); `AccessAction` is a closed vocabulary shared by
-- every module, so the names are `crm_leads.contact_links.<action>`:
--
--   contact_links.read     list and read link evidence
--   contact_links.create   record that a contact was linked to a lead, with a
--                          method from the closed list (high-risk: identity
--                          linkage, `Idempotency-Key`, audited at warning)
--   contact_links.revoke   revoke a link (high-risk, `Idempotency-Key`, audited
--                          at warning); the evidence row is kept
--
-- All three are tenant-scoped (the default `scope`), so a new tenant's `owner`
-- role receives them through `createTenantWithOwner`.
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'contact_links', 'read',
   'Read contact link evidence: which platform contact was linked to which lead, by which closed method, who recorded it and whether it was revoked'),
  ('crm_leads', 'contact_links', 'create',
   'Record that a platform contact was linked to a lead, with a method from the closed deterministic list (high-risk, audited at warning)'),
  ('crm_leads', 'contact_links', 'revoke',
   'Revoke a contact link; the evidence row is kept (high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
