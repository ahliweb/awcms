-- data_lifecycle -- retention of run histories, event markers, daily rollups and
-- preview sessions (Issue #1397, owner decision of 31 December 2026).
-- Forward-only; no applied migration is edited and no row is changed here.
--
-- Seven tables get a `generic` lifecycle descriptor, so
-- `bun run data-lifecycle:archive-purge` (role `awcms_worker`) deletes their old
-- rows, tenant by tenant and in batches. A legal hold on the descriptor or the
-- tenant stops it. This migration adds what the database has to give:
--
--   1. an index on (tenant_id, cursor column) where none leads there;
--   2. DELETE, and SELECT where the worker had none;
--   3. a RESTRICTIVE floor under that DELETE on the two tables where a row gone
--      too early does harm (`sync_push_batches`, `consumer_effects`), as in
--      sql/990 and sql/993. The engine applies the descriptor; the floor still
--      holds when a statement or a later job asks for more.
--
-- `awcms_theming_preview_sessions` holds `token_hash`, a credential column
-- (sql/304). The worker gets SELECT on the three columns the purge reads and
-- never on the token.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The age purge filters by tenant and orders by the cursor column.
CREATE INDEX IF NOT EXISTS awcms_site_search_index_runs_tenant_finished_idx
  ON awcms_site_search_index_runs (tenant_id, finished_at);
CREATE INDEX IF NOT EXISTS awcms_sync_push_batches_tenant_created_idx
  ON awcms_sync_push_batches (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS awcms_reporting_rebuild_runs_tenant_completed_idx
  ON awcms_reporting_rebuild_runs (tenant_id, completed_at);
CREATE INDEX IF NOT EXISTS awcms_reporting_reconciliation_runs_tenant_executed_idx
  ON awcms_reporting_reconciliation_runs (tenant_id, executed_at);
CREATE INDEX IF NOT EXISTS awcms_domain_event_consumer_effects_tenant_applied_idx
  ON awcms_domain_event_consumer_effects (tenant_id, applied_at);

-- 2. The grants.
GRANT SELECT, DELETE ON awcms_site_search_index_runs TO awcms_worker;
GRANT SELECT, DELETE ON awcms_sync_push_batches TO awcms_worker;
GRANT SELECT, DELETE ON awcms_reporting_rebuild_runs TO awcms_worker;
GRANT SELECT, DELETE ON awcms_reporting_reconciliation_runs TO awcms_worker;
GRANT SELECT, DELETE ON awcms_domain_event_consumer_effects TO awcms_worker;
GRANT SELECT, DELETE ON awcms_domain_event_activity_daily TO awcms_worker;
GRANT SELECT (id, tenant_id, expires_at)
  ON awcms_theming_preview_sessions TO awcms_worker;
GRANT DELETE ON awcms_theming_preview_sessions TO awcms_worker;

-- 3. The floors. ANDed with tenant isolation, and each equal to the shortest
-- period its descriptor allows. The worker holds no UPDATE on either table, so
-- it cannot move the clock of an existing row.
DROP POLICY IF EXISTS awcms_sync_push_batches_worker_retention_floor
  ON awcms_sync_push_batches;

CREATE POLICY awcms_sync_push_batches_worker_retention_floor
  ON awcms_sync_push_batches
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (created_at < now() - interval '90 days');

DROP POLICY IF EXISTS awcms_domain_event_consumer_effects_worker_retention_floor
  ON awcms_domain_event_consumer_effects;

CREATE POLICY awcms_domain_event_consumer_effects_worker_retention_floor
  ON awcms_domain_event_consumer_effects
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    applied_at < now() - interval '180 days'
    AND NOT EXISTS (
      SELECT 1 FROM awcms_domain_event_deliveries d
      WHERE d.tenant_id = awcms_domain_event_consumer_effects.tenant_id
        AND d.consumer_name = awcms_domain_event_consumer_effects.consumer_name
        AND d.event_id = awcms_domain_event_consumer_effects.event_id
    )
  );
