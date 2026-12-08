-- crm_leads -- `leads.anonymize`: the erasure becomes its own permission
-- (Issue #1868, ADR-0141, ADR-0058, ADR-0153 section 7).
--
-- `POST /api/v1/crm-leads/leads/{id}/anonymize` was gated by `leads.delete`,
-- the key the REVERSIBLE soft delete also uses, so a person could erase a data
-- subject's record for good with the same grant that only hides a row. The
-- irreversible act is now `crm_leads.leads.anonymize`, high-risk, and its
-- descriptor sets `requiresMfaEnrolment` (code, not a column: no UPDATE can
-- clear it): the chokepoint refuses a holder with no active MFA factor. The
-- soft delete (`DELETE /leads/{id}`) stays on `leads.delete`.
--
-- ## Tenants that already exist
--
-- The catalog row below only reaches the GLOBAL catalogue. A role created before
-- this migration holds `leads.delete` and not `leads.anonymize`, so without the
-- grant below the erasure would stop working for every existing erasure
-- operator (a data subject's request unanswerable) the moment the route
-- switched keys.
--
-- Pattern: the one `sql/107` and `sql/416` use (a grant written by the
-- migration, anti-joined, idempotent), narrowed to the roles that ALREADY hold
-- `crm_leads.leads.delete`. That is exactly the population that could erase
-- before, so this adds NO authority to anyone: a role that never held delete
-- (read-only, assign-only, a bare owner-less custom role) gets nothing, and
-- there is no blanket "owner" grant (an owner who had removed delete from the
-- owner role keeps it removed). The people it covers now ALSO need an enrolled
-- MFA factor to exercise it, which is the point of the change.
--
-- Not covered, and deliberately: an ABAC policy, a scoped assignment grant or
-- an ownership grant that named `crm_leads.leads.delete` is not translated; the
-- tenant adds `leads.anonymize` where it wants the erasure (a role it already
-- administers). Fail-closed: those holders lose the erasure until granted, they
-- never gain it by accident.
--
-- Every tenant is processed under its own `app.current_tenant_id`, because
-- `awcms_role_permissions` and `awcms_roles` are FORCE ROW LEVEL SECURITY and
-- the statement is cross-tenant (the `sql/485` pattern; `awcms_tenants` is
-- RLS-free). The setting is transaction-local and is restored to its previous
-- value before the block ends. Idempotent: anti-join on the grant, and the catalogue insert is
-- ON CONFLICT DO NOTHING.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'leads', 'anonymize',
   'Anonymise a lead irreversibly on a data subject''s erasure request; funnel counts are kept. Requires an enrolled MFA factor (high-risk, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The soft-delete permission no longer includes erasure; say so in the catalogue.
UPDATE awcms_permissions
SET description = 'Soft-delete a lead (reversible: it can be restored); funnel counts are kept (high-risk, audited at warning)'
WHERE module_key = 'crm_leads'
  AND activity_code = 'leads'
  AND action = 'delete';

DO $migration$
DECLARE
  v_tenant uuid;
  v_anonymize uuid;
  v_delete uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  SELECT id INTO v_anonymize FROM awcms_permissions
  WHERE module_key = 'crm_leads' AND activity_code = 'leads' AND action = 'anonymize';
  SELECT id INTO v_delete FROM awcms_permissions
  WHERE module_key = 'crm_leads' AND activity_code = 'leads' AND action = 'delete';

  IF v_anonymize IS NULL OR v_delete IS NULL THEN
    RAISE EXCEPTION 'crm_leads leads.anonymize / leads.delete missing from the permission catalogue';
  END IF;

  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);

    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT held.tenant_id, held.role_id, v_anonymize
    FROM awcms_role_permissions held
    JOIN awcms_roles r
      ON r.id = held.role_id
     AND r.tenant_id = held.tenant_id
     AND r.deleted_at IS NULL
    WHERE held.tenant_id = v_tenant
      AND held.permission_id = v_delete
      AND NOT EXISTS (
        SELECT 1 FROM awcms_role_permissions existing
        WHERE existing.tenant_id = held.tenant_id
          AND existing.role_id = held.role_id
          AND existing.permission_id = v_anonymize
      );
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$migration$;
