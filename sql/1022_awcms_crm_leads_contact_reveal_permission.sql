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
-- ## Who holds it
--
-- This migration extends the GLOBAL catalog and grants nothing, so no role that
-- exists when it runs holds the key. Nobody could read a contact in clear
-- before. Two things do grant it, both to the `owner` role and to no other:
--
--   * a tenant created AFTER this migration: `platform-bootstrap.ts` gives its
--     owner role every tenant permission that exists then, this one included;
--   * `bun run identity-access:permissions:backfill`, for the owner role of a
--     tenant created earlier.
--
-- Every other role holds it only when somebody of the tenant grants it. A tenant
-- that wants its owner role without it removes it from that role.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'contact_points', 'reveal',
   'Reveal ONE contact point of ONE lead in clear (also needs leads.read for that lead; at most 30 attempts per person in 60 minutes; high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
