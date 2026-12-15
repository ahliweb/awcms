-- reporting -- retention of expired export runs and their artifacts
-- (Issue #1969, finding B-PERF-04, parent #2008):
--
--   * `awcms_reporting_export_runs.expires_at` used to do one thing: refuse a
--     download after it (`GET /api/v1/reports/exports/runs/{id}/download`
--     answers 410). Nothing ever deleted the artifact file or the row, so disk
--     and table grew linearly with (tenants x schedules x frequency) and an
--     expired file kept the tenant's data under `REPORTING_EXPORT_ROOT_PATH`.
--   * A row whose `expires_at` passed MORE THAN ONE DAY AGO is now deleted by
--     `reporting:exports:purge`, after the artifact file it points at.
--
-- Forward-only; `sql/015` and `sql/022` are applied and are NOT edited. No
-- column is added and nothing is backfilled: `expires_at` is written by the code
-- that writes the row (`generateExportRun`, from `REPORTING_EXPORT_RETENTION_DAYS`).
--
-- ## Why one day AFTER expiry and not at expiry
--
-- `awcms_app` computes `expires_at` from a JavaScript clock and the download
-- route compares with it, while the floor below compares with the database
-- clock; one day absorbs any skew between them, so a download the route still
-- considers valid never races a purge. The descriptor in `reporting/module.ts`
-- cannot say 0 days either (`retentionMinDays` must be positive), so the day is
-- also the smallest honest value. A failed run has no artifact and
-- `expires_at IS NULL`; a NULL comparison is not true, so the floor never lets
-- the worker delete one (they are a separate, still-open question, see the
-- module README).
--
-- ## What `awcms_worker` may do
--
-- It already held SELECT and INSERT on this table (`sql/022`: the dispatch job
-- writes the runs). This file only adds DELETE, bounded per row by a RESTRICTIVE
-- `FOR DELETE TO awcms_worker` policy ANDed with the existing tenant-isolation
-- policy: the worker may delete only its own tenant's rows AND only those past
-- the window, whatever the job (or a bug in it) asks for. A wrong predicate in
-- the job removes less, never more. `awcms_app` is unaffected.
--
-- The one day is the descriptor's own floor (`reporting/module.ts`) and the
-- job's window (`application/export-retention-purge.ts`); lowering one without
-- the others is refused by tests/reporting-export-retention.test.ts.
--
-- ## Indexes
--
-- `sql/015` already has `(tenant_id, expires_at)`, which serves the purge's
-- oldest-first scan; no index is added.
--
-- A REVOKE only removes a privilege granted BY THE SAME GRANTOR (sql/304); this
-- file grants, it does not revoke. `security:readiness` asks the catalog
-- afterwards and fails the deploy if the worker holds anything but
-- SELECT, INSERT and DELETE here.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

GRANT DELETE ON awcms_reporting_export_runs TO awcms_worker;

DROP POLICY IF EXISTS awcms_reporting_export_runs_worker_retention_floor
  ON awcms_reporting_export_runs;

CREATE POLICY awcms_reporting_export_runs_worker_retention_floor
  ON awcms_reporting_export_runs
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '1 day');
