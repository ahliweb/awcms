-- Composite-key parents for the phase-1 tenant-scoped foreign keys (Issue
-- #1640, step 1 of 3; sql/541 adds the child keys, sql/542 validates them).
--
-- Additive and forward-only. Four parent tables gain `UNIQUE (tenant_id, id)` so
-- a child key `(tenant_id, col) -> parent (tenant_id, id)` has something to
-- reference. `id` is already the primary key, so the new key can never be
-- violated by existing rows: building it cannot fail on data.
--
--   awcms_identities          (for awcms_visit_events, awcms_visitor_sessions)
--   awcms_news_media_objects  (for awcms_news_portal_ad_placements)
--   awcms_tenant_domains      (for awcms_engagement_source_domains)
--   awcms_workflow_instances  (for awcms_hr_attendance_corrections,
--                              awcms_omes_operation_requests,
--                              awcms_omes_ai_egress_approvals)
--
-- `awcms_tenant_users` already carries `awcms_tenant_users_tenant_id_key`
-- `(tenant_id, id)`, so it needs nothing here.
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
-- awcms_identities, awcms_news_media_objects, awcms_tenant_domains,
-- awcms_workflow_instances. Run in a quiet window on a large production
-- database; the build time follows the row count of the largest of the four.
--
-- ## Rollback
--
-- Forward-only by repo rule (applied migrations are immutable). To undo this
-- step by hand, AFTER undoing sql/541 (a child key depends on these), drop the
-- constraint `<parent>_tenant_id_key` from each of the four parents. It is a
-- pure addition; leaving it in place is harmless.
CREATE UNIQUE INDEX awcms_identities_tenant_id_key
  ON awcms_identities (tenant_id, id);

CREATE UNIQUE INDEX awcms_news_media_objects_tenant_id_key
  ON awcms_news_media_objects (tenant_id, id);

CREATE UNIQUE INDEX awcms_tenant_domains_tenant_id_key
  ON awcms_tenant_domains (tenant_id, id);

CREATE UNIQUE INDEX awcms_workflow_instances_tenant_id_key
  ON awcms_workflow_instances (tenant_id, id);

ALTER TABLE awcms_identities
  ADD CONSTRAINT awcms_identities_tenant_id_key
  UNIQUE USING INDEX awcms_identities_tenant_id_key;

ALTER TABLE awcms_news_media_objects
  ADD CONSTRAINT awcms_news_media_objects_tenant_id_key
  UNIQUE USING INDEX awcms_news_media_objects_tenant_id_key;

ALTER TABLE awcms_tenant_domains
  ADD CONSTRAINT awcms_tenant_domains_tenant_id_key
  UNIQUE USING INDEX awcms_tenant_domains_tenant_id_key;

ALTER TABLE awcms_workflow_instances
  ADD CONSTRAINT awcms_workflow_instances_tenant_id_key
  UNIQUE USING INDEX awcms_workflow_instances_tenant_id_key;
