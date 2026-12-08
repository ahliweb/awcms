-- Realtime delivery progress of the Telegram queue (Issue #1597, a slice of #1171,
-- ADR-0178).
--
-- Additive and forward-only (ADR-0148 I13): one permission, two indexes and two
-- triggers. No new table, no new queue, no new role, no new grant and no new RLS
-- policy: the stream is a projection of `awcms_telegram_messages`, whose tenant
-- isolation (`ENABLE` + `FORCE` RLS, `sql/216`) is unchanged.
--
--   progress.read   watch the tenant's Telegram delivery progress: counts per status
--                   and the ids and statuses of messages that changed. Enforced
--                   by GET /api/v1/telegram/progress (REST snapshot) and
--                   GET /api/v1/telegram/progress/stream (SSE), both added in this
--                   change (the seed-gap trap in AGENTS.md: a permission nothing
--                   seeds denies even `owner`).
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill`.
--
-- ## Deploy note: this file locks `awcms_telegram_messages`, in three strengths
--
-- Every statement below waits for, and then holds, a table lock; none of them is
-- free on a busy queue:
--
--   CREATE INDEX (plain)  SHARE lock for the whole build: enqueues and
--                         dispatcher finalisations WAIT until it finishes
--                         (reads are not blocked). No `CONCURRENTLY`: the
--                         migration runner wraps each file in a transaction,
--                         and `CREATE INDEX CONCURRENTLY` cannot run inside
--                         one (the constraint `sql/143` and `sql/360` record).
--   CREATE TRIGGER        SHARE ROW EXCLUSIVE lock, taken briefly: it conflicts
--                         with every writer, and with itself.
--
-- There is deliberately NO `DROP TRIGGER IF EXISTS` before the CREATEs: it takes
-- an ACCESS EXCLUSIVE lock, which waits behind every open transaction on the
-- table and then makes every later reader and writer queue behind it, even for
-- a trigger that does not exist yet. The two names are new in this migration and
-- the migration runner applies a file once, so the DROP bought nothing.
--
-- `lock_timeout` below turns a lock that cannot be had into a failed (and
-- retried) migration instead of a queue of stalled enqueues. The Telegram queue
-- is bounded by retention (`telegram:queue:purge`) so the index builds are short;
-- still, run this in a quiet window on a large queue.
SET LOCAL lock_timeout = '10s';

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('telegram_delivery', 'progress', 'read',
   'Watch the tenant''s Telegram delivery progress live (counts per status and message ids with their status; never a chat id, a binding, a recipient, a template variable, a message body, a provider message id or an error text)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The stream's keyset: "what changed after (updated_at, id)", in order.
CREATE INDEX IF NOT EXISTS awcms_telegram_messages_progress_idx
  ON awcms_telegram_messages (tenant_id, updated_at, id)
  INCLUDE (status);

-- The bounded counts (audit M-1): per status, the messages created in the
-- counting window (seven days, `TELEGRAM_PROGRESS_COUNT_WINDOW_DAYS`), counted
-- over at most `TELEGRAM_PROGRESS_COUNT_CAP` entries of THIS index. Status
-- leads `created_at` so each status is one contiguous, range-bounded run: the
-- count never reads more than the cap, however large the queue is.
CREATE INDEX IF NOT EXISTS awcms_telegram_messages_progress_status_idx
  ON awcms_telegram_messages (tenant_id, status, created_at);

-- Wake-up hint (ADR-0154 section 2 and 7, `sql/418`). Same function, same OFF
-- switch (`awcms.realtime_wake`, tested in the WHEN clause first), same payload
-- (a tenant id and a topic name, never a row field).
--
-- `telegram.delivery.progress` counts messages by STATUS, so only an INSERT or a
-- status transition notifies. Bookkeeping updates that leave the status alone
-- (a lease renewal moving `next_attempt_at`, `retry_count`, `updated_at` alone)
-- notify nobody: the WHEN clause compares OLD.status and NEW.status only.
CREATE TRIGGER awcms_telegram_messages_wake_insert
  AFTER INSERT ON awcms_telegram_messages
  FOR EACH ROW
  WHEN (pg_catalog.current_setting('awcms.realtime_wake', true) = 'on')
  EXECUTE FUNCTION awcms_realtime_wake_hint('telegram.delivery.progress');

CREATE TRIGGER awcms_telegram_messages_wake_update
  AFTER UPDATE ON awcms_telegram_messages
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
        AND pg_catalog.current_setting('awcms.realtime_wake', true) = 'on')
  EXECUTE FUNCTION awcms_realtime_wake_hint('telegram.delivery.progress');
