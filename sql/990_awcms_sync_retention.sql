-- sync_storage -- retention of `awcms_sync_inbox` and `awcms_sync_conflicts`
-- (Issue #1695, sub-issue of epic #1397; owner decisions of 6 and 10 December
-- 2026, class "Antrean/arsip"):
--
--   * `awcms_sync_inbox`: a row is DELETED 90 days after `received_at`,
--     whatever its `status` (`received`, `applied` or `rejected`). A row the
--     derived application never processed goes with the rest: the owner chose
--     the received time as the clock, not the outcome.
--   * `awcms_sync_conflicts`: a row is DELETED 90 days after `resolved_at`, and
--     ONLY a `resolved` one. An `open` conflict is never deleted, at any age:
--     it is work somebody still owes a decision on.
--   * The jsonb / free-text columns whose PII status is "unknown"
--     (`payload_json`, `resolution_note`) are HELD: the row policy above still
--     applies, "held" only means that no PII-free claim is made for them and
--     that no per-column anonymisation exists. The rows are deleted whole.
--
-- Forward-only; `sql/010`, `sql/011` and `sql/022` are applied and are NOT
-- edited. No column is added and nothing is backfilled: both clocks already
-- exist and are set by the code that writes the row (`received_at` by the
-- column default, `resolved_at` by the resolve endpoint).
--
-- ## Every row older than its window is due on the FIRST run
--
-- Both clocks describe facts that are already in the past, so the first
-- `sync:retention:purge` run deletes every inbox row received more than 90 days
-- ago and every conflict resolved more than 90 days ago, irreversibly. The job
-- is therefore registered `review-before-first-run` and its crontab line is
-- generated commented out: the operator reads a `--dry-run` per tenant first.
--
-- ## What `awcms_worker` may do (it had NO privilege on either table)
--
--   * read exactly the columns the purge's predicate and the floors look at
--     (never `payload_json`, `resolution_note`, `batch_id` or `resolved_by`);
--   * DELETE, bounded per row by a RESTRICTIVE policy below.
--
-- It gets no INSERT and no UPDATE. That is what the floors rest on: the two
-- clocks (`received_at`, `resolved_at`) and the `status` are not writable by
-- the role the floors restrict, so a statement cannot back-date a row to make
-- it eligible. `awcms_app` is unaffected and still holds no DELETE on either
-- table (sql/021): the runtime role, and so every request path, cannot delete
-- these rows, and the floors below do not bind it.
--
-- A REVOKE only removes a privilege granted BY THE SAME GRANTOR (sql/304): the
-- REVOKE below is a no-op today (sql/022 never granted the worker either table)
-- and is written so the end state does not depend on any earlier grant.
-- `security:readiness` asks the catalog afterwards and fails the deploy if the
-- worker holds anything else, and pins the column lists in
-- `WORKER_COLUMN_GRANTS`.
--
-- ## The floors
--
-- A RESTRICTIVE `FOR DELETE TO awcms_worker` policy is ANDed with the existing
-- tenant-isolation policy, so the worker may delete only its own tenant's rows
-- AND only those past the window, whatever the job (or a bug in it) asks for.
-- The 90 days are the descriptors' own floor (`sync_storage/module.ts`) and the
-- job's window (`application/sync-retention-purge.ts`); lowering one without the
-- others is refused by tests/sync-retention.test.ts.
--
-- A `resolved` conflict whose `resolved_at` is NULL (it cannot be produced by
-- the resolve endpoint, which writes both together) is never deleted: a NULL
-- comparison is not true. That is the safe direction.
--
-- ## Indexes
--
-- The purge reads the oldest eligible rows of one tenant. The predicates are
-- written EXACTLY as the purge writes them for the planner to use the indexes;
-- the conflicts index is partial so that open conflicts (the rows that stay)
-- are not in it.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE INDEX IF NOT EXISTS awcms_sync_inbox_tenant_received_idx
  ON awcms_sync_inbox (tenant_id, received_at);

CREATE INDEX IF NOT EXISTS awcms_sync_conflicts_resolved_idx
  ON awcms_sync_conflicts (tenant_id, resolved_at)
  WHERE status = 'resolved';

REVOKE ALL ON awcms_sync_inbox FROM awcms_worker;
REVOKE ALL ON awcms_sync_conflicts FROM awcms_worker;

GRANT SELECT (id, tenant_id, received_at) ON awcms_sync_inbox TO awcms_worker;
GRANT DELETE ON awcms_sync_inbox TO awcms_worker;

GRANT SELECT (id, tenant_id, status, resolved_at)
  ON awcms_sync_conflicts TO awcms_worker;
GRANT DELETE ON awcms_sync_conflicts TO awcms_worker;

DROP POLICY IF EXISTS awcms_sync_inbox_worker_retention_floor
  ON awcms_sync_inbox;

CREATE POLICY awcms_sync_inbox_worker_retention_floor
  ON awcms_sync_inbox
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (received_at < now() - interval '90 days');

DROP POLICY IF EXISTS awcms_sync_conflicts_worker_retention_floor
  ON awcms_sync_conflicts;

CREATE POLICY awcms_sync_conflicts_worker_retention_floor
  ON awcms_sync_conflicts
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (status = 'resolved' AND resolved_at < now() - interval '90 days');
