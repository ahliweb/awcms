-- Realtime delivery progress of the push queue (Issue #1597, a slice of #1171,
-- ADR-0178).
--
-- Additive and forward-only (ADR-0148 I13): one permission, two indexes and two
-- triggers. No new table, no new queue, no new role, no new grant and no new RLS
-- policy: the stream is a projection of `awcms_push_messages`, whose tenant
-- isolation (`ENABLE` + `FORCE` RLS, `sql/093`) is unchanged.
--
--   progress.read   watch the tenant's push delivery progress: counts per status
--                   and the ids and statuses of messages that changed. Enforced
--                   by GET /api/v1/push/progress (REST snapshot) and
--                   GET /api/v1/push/progress/stream (SSE), both added in this
--                   change (the seed-gap trap in AGENTS.md: a permission nothing
--                   seeds denies even `owner`).
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
--
-- ## Deploy note: this migration locks the push queue while it runs
--
-- No `CONCURRENTLY`: the migration runner wraps each file in a transaction, and
-- `CREATE INDEX CONCURRENTLY` cannot run inside one (the same constraint
-- `sql/143` and `sql/360` record). Two locks are held on `awcms_push_messages`,
-- both until the migration's COMMIT:
--
--   - `CREATE INDEX` takes SHARE: enqueues and dispatcher finalisations WAIT
--     until both builds finish;
--   - `DROP TRIGGER IF EXISTS` (and `CREATE TRIGGER`) take ACCESS EXCLUSIVE:
--     for the rest of the transaction even plain reads of the table wait. The
--     runner's `lock_timeout` (5 s) makes the migration FAIL, and roll back
--     whole, if a long transaction on the table blocks it, rather than queue
--     everyone behind it; re-run it in a quiet window.
--
-- The push queue is bounded by retention (`push:queue:purge`), so the builds
-- are short.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('push_delivery', 'progress', 'read',
   'Watch the tenant''s push delivery progress live (counts per status and message ids with their status; never a device, an endpoint, a recipient, a title or body, or a provider response)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The stream's keyset: "what changed after (updated_at, id)", in order.
CREATE INDEX IF NOT EXISTS awcms_push_messages_progress_idx
  ON awcms_push_messages (tenant_id, updated_at, id)
  INCLUDE (status);

-- The bounded counts: per status, messages created in the counting window
-- (seven days), at most `PUSH_PROGRESS_COUNT_CAP` rows read per status. Leading
-- with `(tenant_id, status, created_at)` lets each per-status probe walk a
-- narrow index range and stop at the cap, instead of aggregating every row of
-- the tenant's window (measured: a parallel sequential scan of 500 000 rows,
-- about 79 ms per tick, with the earlier `(tenant_id, created_at)` shape).
CREATE INDEX IF NOT EXISTS awcms_push_messages_progress_window_idx
  ON awcms_push_messages (tenant_id, status, created_at);

-- Wake-up hint (ADR-0154 section 2 and 7, `sql/418`). Same function, same OFF
-- switch (`awcms.realtime_wake`, tested in the WHEN clause first), same payload
-- (a tenant id and a topic name, never a row field).
--
-- `push.delivery.progress` counts messages by STATUS, so only an INSERT or a
-- status transition notifies. Bookkeeping updates that leave the status alone
-- (a lease renewal moving `next_attempt_at`, `retry_count`, `updated_at` alone)
-- notify nobody: the WHEN clause compares OLD.status and NEW.status only.
DROP TRIGGER IF EXISTS awcms_push_messages_wake_insert
  ON awcms_push_messages;
CREATE TRIGGER awcms_push_messages_wake_insert
  AFTER INSERT ON awcms_push_messages
  FOR EACH ROW
  WHEN (pg_catalog.current_setting('awcms.realtime_wake', true) = 'on')
  EXECUTE FUNCTION awcms_realtime_wake_hint('push.delivery.progress');

DROP TRIGGER IF EXISTS awcms_push_messages_wake_update
  ON awcms_push_messages;
CREATE TRIGGER awcms_push_messages_wake_update
  AFTER UPDATE ON awcms_push_messages
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
        AND pg_catalog.current_setting('awcms.realtime_wake', true) = 'on')
  EXECUTE FUNCTION awcms_realtime_wake_hint('push.delivery.progress');
