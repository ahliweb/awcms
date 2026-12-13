-- Issue #1818 / ADR-0185 slice S2 -- the two roles of the workflow purge and the
-- privileges of the one that deletes. Forward-only; applied migrations are NOT
-- edited. No job exists yet (S3): this slice makes a purge POSSIBLE only through
-- a direct call of the definer functions of sql/795, and only for an instance
-- that sql/759 says is eligible.
--
-- ## Two roles, and why neither is `awcms_app` or `awcms_worker`
--
--   * `awcms_workflow_purge_owner` -- NOLOGIN, no members, no bypass. It OWNS the
--     two definer functions and is the ONE role the delete exemptions of sql/793
--     and the RESTRICTIVE floors of sql/794 name. A transaction-local flag could
--     not carry that exemption: any role that can run SQL can set one, `awcms_app`
--     included, which would reopen the append-only decision log (#999) for the
--     very role #999 closed it against. `current_user` inside a SECURITY DEFINER
--     function is the function's owner, which no other role can become without
--     membership; `security:readiness` pins the membership as empty.
--   * `awcms_workflow_purge` -- the role of the job of slice S3. It holds EXECUTE
--     on exactly two functions and NO table privilege at all. It ships NOLOGIN
--     and passwordless, like every dedicated-role job of this repo
--     (`awcms_telegram_engagement_dispatch`, sql/353): a deployment that enables
--     the job activates LOGIN with a secret. (ADR-0185 says "LOGIN role"; the
--     repo convention is opt-in activation, recorded as a deviation in the PR.)
--
-- ## What the owner role can touch -- every grant is a COLUMN, except DELETE
--
-- READ: the columns the eligibility functions, the floors and the guard triggers
-- (which run as this role while a function runs) look at, plus the columns of
-- the decision rows the tombstone digest is made of. WRITE: DELETE on the five
-- tables of the tree (DELETE has no column form), and INSERT of the tombstone
-- columns -- never `id` or `purged_at`, so it cannot date a tombstone. NO
-- INSERT, NO UPDATE and NO TRUNCATE anywhere else, `awcms_workflow_definitions`
-- included. Row locking (`SELECT ... FOR UPDATE`) needs an UPDATE privilege, so
-- the function serialises concurrent purges with an advisory lock instead and
-- the role keeps "no UPDATE" (see sql/795).
--
-- The role reads four tables of other modules (the referencers) by the ONE
-- column each that points at an instance, and the global floors and legal holds
-- by the columns the eligibility function reads. It holds no privilege on
-- anything of the payroll family.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_workflow_purge_owner'
  ) THEN
    CREATE ROLE awcms_workflow_purge_owner
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_workflow_purge'
  ) THEN
    CREATE ROLE awcms_workflow_purge
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_workflow_purge_owner;
GRANT USAGE ON SCHEMA public TO awcms_workflow_purge;

-- The tree.
GRANT SELECT (id, tenant_id, status, completed_at, updated_at, resource_type,
              resource_id)
  ON awcms_workflow_instances TO awcms_workflow_purge_owner;
GRANT SELECT (id, tenant_id, workflow_instance_id)
  ON awcms_workflow_tasks TO awcms_workflow_purge_owner;
GRANT SELECT (id, tenant_id, workflow_task_id)
  ON awcms_workflow_task_assignments TO awcms_workflow_purge_owner;
GRANT SELECT (id, tenant_id, workflow_instance_id)
  ON awcms_workflow_join_arrivals TO awcms_workflow_purge_owner;
-- The columns the tombstone digest is made of, and the task the row hangs off.
GRANT SELECT (id, tenant_id, workflow_task_id, decision,
              decided_by_tenant_user_id, on_behalf_of_tenant_user_id, created_at)
  ON awcms_workflow_decisions TO awcms_workflow_purge_owner;

GRANT DELETE ON awcms_workflow_instances TO awcms_workflow_purge_owner;
GRANT DELETE ON awcms_workflow_tasks TO awcms_workflow_purge_owner;
GRANT DELETE ON awcms_workflow_task_assignments TO awcms_workflow_purge_owner;
GRANT DELETE ON awcms_workflow_join_arrivals TO awcms_workflow_purge_owner;
GRANT DELETE ON awcms_workflow_decisions TO awcms_workflow_purge_owner;

-- The tombstone: INSERT of the columns it carries; never `id` or `purged_at`.
GRANT SELECT (tenant_id, instance_id)
  ON awcms_workflow_purge_tombstones TO awcms_workflow_purge_owner;
GRANT INSERT (tenant_id, instance_id, resource_type, resource_id, final_status,
              completed_at, completed_at_legacy, decisions_count,
              assignments_count, join_arrivals_count, tasks_count,
              decisions_digest)
  ON awcms_workflow_purge_tombstones TO awcms_workflow_purge_owner;

-- What eligibility reads outside the tree: the floors, the legal holds and the
-- one column of each referencing table that points at an instance.
GRANT SELECT (resource_type, min_retention_months)
  ON awcms_workflow_resource_retention TO awcms_workflow_purge_owner;
GRANT SELECT (tenant_id, descriptor_key, status, starts_at, ends_at)
  ON awcms_data_lifecycle_legal_holds TO awcms_workflow_purge_owner;
GRANT SELECT (tenant_id, workflow_instance_id)
  ON awcms_hr_attendance_corrections TO awcms_workflow_purge_owner;
GRANT SELECT (tenant_id, approval_instance_id)
  ON awcms_procurement_documents TO awcms_workflow_purge_owner;
GRANT SELECT (tenant_id, workflow_instance_id)
  ON awcms_omes_operation_requests TO awcms_workflow_purge_owner;
GRANT SELECT (tenant_id, workflow_instance_id)
  ON awcms_omes_ai_egress_approvals TO awcms_workflow_purge_owner;
