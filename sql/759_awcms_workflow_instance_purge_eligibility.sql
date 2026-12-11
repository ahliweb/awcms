-- Issue #1818 / ADR-0185 slice S1 (expand) -- WHEN a workflow instance may be
-- purged, stated ONCE. Forward-only. Nothing in this slice deletes anything and
-- no role is granted EXECUTE: the callers (the S2 delete triggers, the RESTRICTIVE
-- floors and the S2 definer functions) get it with the slice that creates them.
--
-- ## Two functions, one place to reason about
--
--   * `awcms_workflow_instance_referenced(tenant, instance)` is the ONLY place
--     that knows which tables point at an instance. Today four do:
--       - `awcms_hr_attendance_corrections.workflow_instance_id` (FK, NO ACTION,
--         never deleted): an explicit check, so the answer is a clean "held" and
--         not a raised 23503 that would abort a batch;
--       - `awcms_procurement_documents.approval_instance_id` (a plain uuid with
--         NO foreign key: the case no constraint catches);
--       - `awcms_omes_operation_requests.workflow_instance_id` and
--         `awcms_omes_ai_egress_approvals.workflow_instance_id` (FK, ON DELETE
--         SET NULL: deleting the instance would silently null "which approval
--         decided this", so the purge never performs that SET NULL: it holds).
--     A column added tomorrow that stores an instance id is the failure mode that
--     cost media_library a design round, so a static gate
--     (`tests/workflow-instance-reference-catalogue.test.ts`) fails the build
--     unless this function names it or an exemption says why not.
--
--   * `awcms_workflow_instance_purge_eligible(tenant, instance)` is true only
--     when ALL hold: the instance is `approved`, `rejected` or `cancelled`
--     (never `pending`); the clock `COALESCE(completed_at, updated_at)` is older
--     than 24 months AND older than the floor of its `resource_type`
--     (`awcms_workflow_resource_retention`, default 24); nothing references it;
--     and no ACTIVE legal hold covers it (tenant-wide, or any descriptor of this
--     module: `workflow.*`).
--
-- ## Both are plain SECURITY INVOKER, read-only, STABLE
--
-- They see what the CALLER sees under FORCE ROW LEVEL SECURITY, so the caller's
-- tenant context decides the answer, exactly like the tables they read. A
-- caller that cannot see a referencing row would think the instance free: the
-- S2 `security:readiness` pins therefore require that the only policy reaching
-- the purge owner on each referencing table is its tenant isolation, and probe
-- it with a positive control.
--
-- NULL arguments answer "referenced" / "not eligible" (fail closed). `now()` is
-- the start of the calling transaction: it can only be EARLIER than the true
-- instant, so an instance becomes eligible marginally later, never sooner.
--
-- Every table is schema-qualified and the search path is pinned
-- (sql/048, sql/184 convention): `awcms_app` holds TEMP.

CREATE OR REPLACE FUNCTION awcms_workflow_instance_referenced(
  p_tenant_id uuid,
  p_instance_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT p_tenant_id IS NULL
    OR p_instance_id IS NULL
    OR EXISTS (
      SELECT 1 FROM public.awcms_hr_attendance_corrections c
      WHERE c.tenant_id = p_tenant_id AND c.workflow_instance_id = p_instance_id
    )
    OR EXISTS (
      SELECT 1 FROM public.awcms_procurement_documents d
      WHERE d.tenant_id = p_tenant_id AND d.approval_instance_id = p_instance_id
    )
    OR EXISTS (
      SELECT 1 FROM public.awcms_omes_operation_requests o
      WHERE o.tenant_id = p_tenant_id AND o.workflow_instance_id = p_instance_id
    )
    OR EXISTS (
      SELECT 1 FROM public.awcms_omes_ai_egress_approvals a
      WHERE a.tenant_id = p_tenant_id AND a.workflow_instance_id = p_instance_id
    )
$function$;

COMMENT ON FUNCTION awcms_workflow_instance_referenced(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 5. True when any table that points at a workflow instance still holds a row for it (HR attendance correction, procurement document, OMES operation request, OMES AI egress approval), or when an argument is NULL. The one place that knows the referencers; a static gate keeps it complete. SECURITY INVOKER, read-only: it sees what the caller sees under FORCE RLS.';

CREATE OR REPLACE FUNCTION awcms_workflow_instance_purge_eligible(
  p_tenant_id uuid,
  p_instance_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT i.status IN ('approved', 'rejected', 'cancelled')
      AND COALESCE(i.completed_at, i.updated_at) < now() - make_interval(
        months => GREATEST(
          24,
          COALESCE(
            (SELECT r.min_retention_months
             FROM public.awcms_workflow_resource_retention r
             WHERE r.resource_type = i.resource_type),
            24
          )
        )
      )
      AND NOT public.awcms_workflow_instance_referenced(i.tenant_id, i.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = i.tenant_id
          AND h.status = 'active'
          AND h.starts_at <= now()
          AND (h.ends_at IS NULL OR h.ends_at > now())
          AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'workflow.%')
      )
    FROM public.awcms_workflow_instances i
    WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id
  ), false)
$function$;

COMMENT ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 4. True only for a finished (approved, rejected, cancelled) instance whose COALESCE(completed_at, updated_at) is older than 24 months and than its resource_type floor (awcms_workflow_resource_retention), that nothing references (awcms_workflow_instance_referenced) and that no active legal hold (tenant-wide or workflow.*) covers; false for an unknown instance or a NULL argument. SECURITY INVOKER, read-only, STABLE.';

REVOKE ALL ON FUNCTION awcms_workflow_instance_referenced(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) FROM PUBLIC;
