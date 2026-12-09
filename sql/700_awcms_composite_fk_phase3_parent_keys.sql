-- Composite-key parents for the phase-3 tenant-scoped foreign keys of the
-- sync_storage, reporting and theming modules (Issue #1640, step 1 of 3;
-- sql/701 adds the child keys, sql/702 validates them). Phase 1 is sql/540-542,
-- phase 2 is sql/780-782.
--
-- Additive and forward-only. Three parent tables gain `UNIQUE (tenant_id, id)`
-- so a child key `(tenant_id, col) -> parent (tenant_id, id)` has something to
-- reference. `id` is already the primary key, so the new key can never be
-- violated by existing rows: building it cannot fail on data.
--
--   sync_storage: awcms_sync_nodes
--   reporting:    awcms_reporting_scheduled_exports
--   theming:      awcms_theming_config_versions
--
-- awcms_profiles (the parent of the profile_identity keys in sql/701) already
-- carries `awcms_profiles_tenant_id_key UNIQUE (tenant_id, id)` since sql/174, so
-- it needs nothing here.
--
-- ## Locks (read this before running on a live database)
--
-- The runner wraps each file in one transaction, so `CREATE INDEX CONCURRENTLY`
-- is unavailable (it cannot run inside a transaction block). Each parent is done
-- in two steps instead of a bare unique constraint, which would build the index
-- under ACCESS EXCLUSIVE and block reads for the whole build:
--
--   1. `CREATE UNIQUE INDEX`: SHARE lock. Reads keep working, writes to that
--      parent wait while the index builds (a scan of one table).
--   2. `ADD CONSTRAINT ... UNIQUE USING INDEX`: ACCESS EXCLUSIVE, but only for
--      the catalog change; no scan, no build.
--
-- Both locks are held to the end of the file's transaction, so the runner's
-- `lock_timeout` (5s) bounds how long we wait for each table and a timeout rolls
-- the whole file back, leaving nothing half-applied. Tables locked, in order:
-- the three above. All three are small (nodes, schedules, config versions).
--
-- ## Rollback
--
-- Forward-only by repo rule (applied migrations are immutable). To undo this
-- step by hand, AFTER undoing sql/701 (a child key depends on these), drop the
-- constraint `<parent>_tenant_id_key` from each of the three parents. It is a
-- pure addition; leaving it in place is harmless.
CREATE UNIQUE INDEX awcms_sync_nodes_tenant_id_key
  ON awcms_sync_nodes (tenant_id, id);

CREATE UNIQUE INDEX awcms_reporting_scheduled_exports_tenant_id_key
  ON awcms_reporting_scheduled_exports (tenant_id, id);

CREATE UNIQUE INDEX awcms_theming_config_versions_tenant_id_key
  ON awcms_theming_config_versions (tenant_id, id);

ALTER TABLE awcms_sync_nodes
  ADD CONSTRAINT awcms_sync_nodes_tenant_id_key
  UNIQUE USING INDEX awcms_sync_nodes_tenant_id_key;

ALTER TABLE awcms_reporting_scheduled_exports
  ADD CONSTRAINT awcms_reporting_scheduled_exports_tenant_id_key
  UNIQUE USING INDEX awcms_reporting_scheduled_exports_tenant_id_key;

ALTER TABLE awcms_theming_config_versions
  ADD CONSTRAINT awcms_theming_config_versions_tenant_id_key
  UNIQUE USING INDEX awcms_theming_config_versions_tenant_id_key;
