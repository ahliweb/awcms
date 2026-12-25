-- crm_leads -- the `contact_points.reveal` permission (Issue #2336, ADR-0153
-- addendum of 26 December 2026).
--
-- `POST /api/v1/crm-leads/leads/{id}/contact-points/{contactPointId}/reveal`
-- answers ONE stored contact value of ONE lead in clear, so that a staff member
-- can call or write to the person. It is its own permission: `leads.read` shows
-- the masked form only, and `leads.export` (sql/952) and `leads.subject_export`
-- (sql/955) are masked too. A caller needs this key AND `leads.read` for the
-- lead, in the lead's scope.
--
-- High-risk (`reveal` is in HIGH_RISK_ACTIONS). Enforced by the route in the
-- same change (the permission-never-seeded trap in AGENTS.md).
--
-- Deliberately NOT granted to any existing role. Nobody could read a contact in
-- clear before, so nobody holds it until the tenant grants it. Fail-closed.
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill` to give its owner role the key.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'contact_points', 'reveal',
   'Reveal ONE contact point of ONE lead in clear (also needs leads.read for that lead; at most 30 attempts per person in 60 minutes; high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
