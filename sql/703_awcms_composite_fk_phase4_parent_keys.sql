-- Composite-key parents for the phase-4 tenant-scoped foreign keys of the
-- identity_access roles/access group, the email module and the omes module
-- (Issue #1640, step 1 of 3; sql/704 adds the child keys, sql/705 validates
-- them). Phase 1 is sql/540-542, phase 2 is sql/780-782, phase 3 is sql/700-702.
--
-- Additive and forward-only. Two parent tables gain `UNIQUE (tenant_id, id)` so
-- a child key `(tenant_id, col) -> parent (tenant_id, id)` has something to
-- reference. `id` is already the primary key, so the new key can never be
-- violated by existing rows: building it cannot fail on data.
--
--   email: awcms_email_messages
--   omes:  awcms_omes_operation_requests
--
-- awcms_roles (the parent of the role keys in sql/704) carries
-- `awcms_roles_tenant_id_key UNIQUE (tenant_id, id)` and awcms_tenant_users
-- carries `awcms_tenant_users_tenant_id_key UNIQUE (tenant_id, id)`, both from
-- long before #1640, so neither needs anything here.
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
-- awcms_email_messages, awcms_omes_operation_requests.
--
-- awcms_email_messages is the one to watch: it holds every queued message of
-- every tenant (terminal rows live 90 days, ADR-0094) and is written by the
-- dispatcher continuously, so on a busy installation the index build holds
-- writers for as long as one scan of the table takes. Run the migration in a
-- quiet window or watch `lock_timeout` (a rollback is safe; rerun it).
-- awcms_omes_operation_requests is small (one row per operation request).
--
-- ## Rollback
--
-- Forward-only by repo rule (applied migrations are immutable). To undo this
-- step by hand, AFTER undoing sql/704 (a child key depends on these), drop the
-- constraint `<parent>_tenant_id_key` from each of the two parents. It is a
-- pure addition; leaving it in place is harmless.
CREATE UNIQUE INDEX awcms_email_messages_tenant_id_key
  ON awcms_email_messages (tenant_id, id);

CREATE UNIQUE INDEX awcms_omes_operation_requests_tenant_id_key
  ON awcms_omes_operation_requests (tenant_id, id);

ALTER TABLE awcms_email_messages
  ADD CONSTRAINT awcms_email_messages_tenant_id_key
  UNIQUE USING INDEX awcms_email_messages_tenant_id_key;

ALTER TABLE awcms_omes_operation_requests
  ADD CONSTRAINT awcms_omes_operation_requests_tenant_id_key
  UNIQUE USING INDEX awcms_omes_operation_requests_tenant_id_key;
