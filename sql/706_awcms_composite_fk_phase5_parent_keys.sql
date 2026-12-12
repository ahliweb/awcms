-- Composite-key parents for the phase-5 tenant-scoped foreign keys of the
-- domain-events group (Issue #1640, step 1 of 3; sql/707 adds the child keys,
-- sql/708 validates them). Phase 1 is sql/540-542, phase 2 is sql/780-782,
-- phase 3 is sql/700-702, phase 4 is sql/703-705.
--
-- Additive and forward-only. Two parent tables gain `UNIQUE (tenant_id, id)` so
-- a child key `(tenant_id, col) -> parent (tenant_id, id)` has something to
-- reference. `id` is already the primary key of both, so the new key can never
-- be violated by existing rows: building it cannot fail on data.
--
--   awcms_domain_events            (parent of deliveries.event_id)
--   awcms_domain_event_deliveries  (parent of deliveries.replay_of_delivery_id
--                                   and of both delivery keys of the replays)
--
-- ## Locks (read this before running on a live database)
--
-- These are the two LARGEST tables of this series. `awcms_domain_events` is the
-- outbox every module appends to, and `awcms_domain_event_deliveries` is
-- written by the dispatcher continuously. Settled delivery rows are purged on a
-- retention clock (ADR-0072, sql/097) but the event rows are not (they have no
-- retention yet), so the events table only grows.
--
-- The runner wraps each file in one transaction, so `CREATE INDEX CONCURRENTLY`
-- is unavailable (it cannot run inside a transaction block). Each parent is done
-- in two steps instead of a bare unique constraint, which would build the index
-- under ACCESS EXCLUSIVE and block reads for the whole build:
--
--   1. `CREATE UNIQUE INDEX`: SHARE lock. Reads keep working, but EVERY writer
--      to that table waits while the index builds (one scan of the table): for
--      awcms_domain_events that is every domain event append of every module.
--   2. `ADD CONSTRAINT ... UNIQUE USING INDEX`: ACCESS EXCLUSIVE, but only for
--      the catalog change; no scan, no build.
--
-- Both locks are held to the end of the file's transaction, so the runner's
-- `lock_timeout` (5s) bounds how long we wait for each table and a timeout rolls
-- the whole file back, leaving nothing half-applied (safe to rerun). Tables
-- locked, in order: awcms_domain_events, awcms_domain_event_deliveries.
--
-- ### Pre-building the index without blocking writers (large installations)
--
-- The statements use `IF NOT EXISTS` on purpose. On an installation where one
-- table scan under a write-blocking lock is too long for the events outbox, an
-- operator can build each index OUT OF BAND, before running this migration, with
-- the same name and `CONCURRENTLY` (outside any transaction, as the table owner):
--
--   CREATE UNIQUE INDEX CONCURRENTLY awcms_domain_events_tenant_id_key
--     ON awcms_domain_events (tenant_id, id);
--   CREATE UNIQUE INDEX CONCURRENTLY awcms_domain_event_deliveries_tenant_id_key
--     ON awcms_domain_event_deliveries (tenant_id, id);
--
-- The migration then skips the build and only attaches the constraint (a
-- catalog change). If a concurrent build failed it leaves an INVALID index of
-- that name: drop it and build again; with the invalid index in place step 2
-- fails loudly ("index ... is not valid") and the file rolls back, so a half
-- built index is never attached.
--
-- ## Rollback
--
-- Forward-only by repo rule (applied migrations are immutable). To undo this
-- step by hand, AFTER undoing sql/707 (a child key depends on these), drop the
-- constraint `<parent>_tenant_id_key` from each of the two parents. It is a
-- pure addition; leaving it in place is harmless.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_domain_events_tenant_id_key
  ON awcms_domain_events (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_domain_event_deliveries_tenant_id_key
  ON awcms_domain_event_deliveries (tenant_id, id);

ALTER TABLE awcms_domain_events
  ADD CONSTRAINT awcms_domain_events_tenant_id_key
  UNIQUE USING INDEX awcms_domain_events_tenant_id_key;

ALTER TABLE awcms_domain_event_deliveries
  ADD CONSTRAINT awcms_domain_event_deliveries_tenant_id_key
  UNIQUE USING INDEX awcms_domain_event_deliveries_tenant_id_key;
