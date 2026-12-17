-- crm_leads -- the `leads.subject_export` permission (Issue #1684, ADR-0153
-- section 7 and T-P1).
--
-- `POST /api/v1/crm-leads/leads/{id}/subject-export` answers a data subject's
-- ACCESS request about ONE prospect: the lead's name, its masked contact
-- points, stage history, milestones, typed extension values and conversion
-- facts as JSON. A prospect is not a tenant member, so ADR-0094's per-member
-- registry cannot reach them (the erasure is `leads.anonymize`, the same
-- reason). It is its own permission: `leads.read` does not carry a disclosure
-- of one person's whole record, and `leads.export` (sql/952) is a bulk CSV of
-- masked contacts for staff.
--
-- High-risk. Its descriptor sets `requiresMfaEnrolment` (code, not a column: no
-- UPDATE can clear it): the chokepoint refuses a holder with no active MFA
-- factor, exactly as for `leads.anonymize` (sql/960). Enforced by the route in
-- the same change (the permission-never-seeded trap in AGENTS.md).
--
-- Deliberately NOT granted to any existing role. An export of one person's
-- record is NEW authority: nobody could produce one before, so nobody holds it
-- until the tenant grants it. Fail-closed.
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill` to give its owner role the key.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'leads', 'subject_export',
   'Export ONE lead''s own data for the data subject''s access request as JSON (masked contact points only, staff notes as metadata only; requires an enrolled MFA factor; high-risk, audited at critical)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
