-- tenant_admin -- `awcms_app` UPDATE on `awcms_tenants` narrowed from the whole
-- table to the nine columns the runtime writes (Issue #1996, finding F-SEC-02;
-- follow-up of `sql/021`, which kept table-wide UPDATE on purpose).
--
-- ## What was open
--
-- `awcms_tenants` is the tenant root and has NO row-level security (ADR-0003:
-- each row IS a tenant, it does not belong to one). `sql/019` granted `awcms_app`
-- UPDATE on every table and `sql/021` removed only DELETE here. So the one fence
-- left between a request-path bug and another tenant's root row was the `WHERE`
-- clause in application code: a SQL-injection or authorization flaw on any
-- `awcms_app` path could rewrite `status` (suspend or reactivate a customer),
-- `tenant_code` (the identifier every public URL and host lookup resolves), the
-- name, or any later column of any tenant.
--
-- ## The writer inventory (every UPDATE of the table, by call site)
--
-- Every writer in `src/`, `scripts/` and `sql/` was grepped; there are exactly
-- two, and both run as `awcms_app` inside a request transaction:
--
--   * `tenant-settings-directory.ts` (`updateTenantSettings`, four statements):
--     tenant_name, legal_name, default_locale, default_theme, updated_at,
--     updated_by.
--   * `tenant-lifecycle.ts` (`transition`, behind `POST /api/v1/tenants/{id}/
--     suspend` and `.../restore`): status, suspended_at, suspension_reason,
--     updated_at.
--
-- Nothing else UPDATEs the table: the worker holds SELECT only (`sql/022`), the
-- setup role SELECT and INSERT, the narrow definer roles SELECT on `id`/`status`,
-- and no trigger or SECURITY DEFINER function writes it. `status` therefore stays
-- in the grant because the lifecycle endpoint really does run as `awcms_app`; it
-- is gated by the platform-scoped `tenant_admin.tenant_lifecycle` permission and
-- audited, and moving it to a narrower role is a separate change.
--
-- ## What is now refused (SQLSTATE 42501)
--
-- `tenant_code`, `id`, `created_at` and `created_by` (and any column a later
-- migration adds) can no longer be written by `awcms_app`: a new column is
-- ungranted until a migration grants it on purpose. The table-wide UPDATE is
-- gone, so `security:readiness` pins the exact column set and reports a
-- re-grant of table-wide UPDATE.
--
-- ## What this does NOT change
--
-- RLS and FORCE are untouched (the table has none, by ADR-0003). INSERT and
-- SELECT stay (the setup-fallback bootstrap inserts the first tenant). A
-- `SELECT ... FOR UPDATE` on the table keeps working: it needs UPDATE on at
-- least one column, which the grant below provides. A role that is the table
-- owner or a superuser is outside every REVOKE; `security:readiness` reports a
-- runtime URL that is not `awcms_app`.
--
-- A REVOKE only removes a privilege granted BY THE SAME GRANTOR (sql/304), and
-- `sql/019` granted it as the migration owner, which is who runs this file.
--
-- Deployments that run custom code updating any other column of `awcms_tenants`
-- as `awcms_app` will now fail with `permission denied`; do the write in a
-- migration (as the owner) or add the column to the grant in a reviewed
-- migration together with `GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS`.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

REVOKE UPDATE ON awcms_tenants FROM awcms_app;

GRANT UPDATE (
  tenant_name,
  legal_name,
  default_locale,
  default_theme,
  status,
  suspended_at,
  suspension_reason,
  updated_at,
  updated_by
) ON awcms_tenants TO awcms_app;
