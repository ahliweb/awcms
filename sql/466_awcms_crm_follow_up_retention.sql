-- crm_follow_up -- status-aware retention of closed tasks, their action
-- history and their settled notifications (Issue #1485, ADR-0159 open question
-- O4, decided by the owner on 24 Nov 2026 as K19.8: closed tasks and settled
-- notifications are deleted after 12 months, a sweep descriptor replaces
-- BOUNDED_BY_DESIGN). Forward-only; `sql/369` is applied and is NOT edited.
--
-- ## What this replaces
--
-- `sql/369` made tasks, notifications and the action history undeletable for
-- every role (a BEFORE DELETE trigger that binds the owner too). They now get
-- real `data_lifecycle` descriptors in `src/modules/crm-follow-up/module.ts`,
-- executed by the delegated adopter `bun run crm-follow-up:retention:purge`
-- (`application/crm-follow-up-retention-purge.ts`). Stop signals, rules and rule
-- revisions are NOT touched: a stop must keep winning for as long as the lead
-- exists, and revisions are the tenant's configuration.
--
-- ## The unit of deletion is a whole CLOSED task -- in the APPLICATION
--
-- A task, its action history and its notifications go together, children first
-- (actions, notifications, then the task), in one transaction. Only a task that
-- is `completed` or `cancelled` and has been so for the whole window is removed;
-- an open or escalated task is a live piece of work and is never removed.
--
-- What the DATABASE adds below is a PER-ROW floor, not that unit and not the
-- legal hold: no role can delete a row that is not closed/settled and older than
-- 365 days (a BEFORE DELETE trigger that holds for any role, the owner
-- included, because it is a trigger and not a policy), and `awcms_worker` -- the
-- only role granted DELETE -- is bound by the same predicate as a RESTRICTIVE
-- policy. The legal hold is enforced by the purge, not by these floors (a hold
-- is a `data_lifecycle` row the floor does not read, as for every module).
--
-- ## The floor rests on a stamp NO role can write (`terminal_at`)
--
-- `closed_at` and `settled_at` are written by the application and the worker
-- with the application's clock: a floor on them could be defeated by closing
-- with an old instant and deleting the row. `terminal_at` is set ONLY by the
-- triggers below, from the database clock, whatever a statement asks for:
--
--   * a task: `now()` when it ENTERS `completed` or `cancelled` (at INSERT or by
--     a status change); NULL while open or escalated; kept unchanged once closed
--     (and a closed task is frozen by `sql/369` anyway).
--   * a notification: `now()` when it leaves `pending`; NULL while pending;
--     kept once settled (a settled notification is frozen by `sql/369`).
--
-- Rows that existed before this migration and are already closed/settled get
-- `terminal_at = now()` (the migration's own instant) by the CONSERVATIVE
-- backfill below: they become deletable a full window after this migration, never
-- earlier, whatever their real age. Without it a pre-existing settled notification
-- would keep `terminal_at` NULL and block its parent task forever (the task cannot
-- be deleted while a child remains). Open/pending rows stay NULL and are stamped
-- by the trigger when they close.
--
-- The window is 365 days: the descriptor's `retentionMinDays` and its default,
-- so the floor and the default agree and a tenant may only keep MORE than the
-- owner's twelve months. Lowering it needs a migration. `awcms_app` still has no
-- DELETE on any of the three tables.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS terminal_at timestamptz;

ALTER TABLE awcms_crm_follow_up_notifications
  ADD COLUMN IF NOT EXISTS terminal_at timestamptz;

-- ---------------------------------------------------------------------------
-- Conservative backfill of rows closed/settled before this migration. Runs
-- BEFORE the stamp triggers exist (their UPDATE branch keeps a NULL stamp on a
-- closed row) and with the two update guards of sql/369 switched off and straight
-- back on (they freeze a closed task and a settled notice, correctly, for
-- everyone). Both tables are FORCE ROW LEVEL SECURITY and this statement is
-- deliberately cross-tenant: with no app.current_tenant_id set, a migration owner
-- that does not bypass RLS would see ZERO rows (or abort), and only where rows
-- exist, so an empty CI database would not show it. FORCE is dropped for the
-- duration and restored below (the sql/103, sql/236 pattern); the runner wraps
-- the file in one transaction and ALTER TABLE holds ACCESS EXCLUSIVE, so no other
-- session sees the tables without it.
-- ---------------------------------------------------------------------------
ALTER TABLE awcms_crm_follow_up_tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_notifications NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_tasks
  DISABLE TRIGGER awcms_crm_follow_up_tasks_update_guard;
ALTER TABLE awcms_crm_follow_up_notifications
  DISABLE TRIGGER awcms_crm_follow_up_notifications_update_guard;

UPDATE awcms_crm_follow_up_tasks
   SET terminal_at = now()
 WHERE status IN ('completed', 'cancelled')
   AND terminal_at IS NULL;

UPDATE awcms_crm_follow_up_notifications
   SET terminal_at = now()
 WHERE status <> 'pending'
   AND terminal_at IS NULL;

ALTER TABLE awcms_crm_follow_up_tasks
  ENABLE TRIGGER awcms_crm_follow_up_tasks_update_guard;
ALTER TABLE awcms_crm_follow_up_notifications
  ENABLE TRIGGER awcms_crm_follow_up_notifications_update_guard;
ALTER TABLE awcms_crm_follow_up_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_notifications FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_tasks_terminal_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.terminal_at := CASE
      WHEN NEW.status IN ('completed', 'cancelled') THEN now()
      ELSE NULL
    END;
  ELSIF NEW.status NOT IN ('completed', 'cancelled') THEN
    NEW.terminal_at := NULL;
  ELSIF OLD.status IN ('completed', 'cancelled') THEN
    NEW.terminal_at := OLD.terminal_at;
  ELSE
    NEW.terminal_at := now();
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_crm_follow_up_tasks_terminal_stamp
  ON awcms_crm_follow_up_tasks;

CREATE TRIGGER awcms_crm_follow_up_tasks_terminal_stamp
  BEFORE INSERT OR UPDATE ON awcms_crm_follow_up_tasks
  FOR EACH ROW
  EXECUTE FUNCTION awcms_crm_follow_up_tasks_terminal_stamp();

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_notifications_terminal_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.terminal_at := CASE
      WHEN NEW.status <> 'pending' THEN now()
      ELSE NULL
    END;
  ELSIF NEW.status = 'pending' THEN
    NEW.terminal_at := NULL;
  ELSIF OLD.status <> 'pending' THEN
    NEW.terminal_at := OLD.terminal_at;
  ELSE
    NEW.terminal_at := now();
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_crm_follow_up_notifications_terminal_stamp
  ON awcms_crm_follow_up_notifications;

CREATE TRIGGER awcms_crm_follow_up_notifications_terminal_stamp
  BEFORE INSERT OR UPDATE ON awcms_crm_follow_up_notifications
  FOR EACH ROW
  EXECUTE FUNCTION awcms_crm_follow_up_notifications_terminal_stamp();

-- ---------------------------------------------------------------------------
-- The role-independent DELETE floors. They replace the blanket refusals of
-- sql/369 (`..._no_delete`, and the DELETE half of `..._task_actions_immutable`,
-- which keeps refusing UPDATE).
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS awcms_crm_follow_up_tasks_no_delete
  ON awcms_crm_follow_up_tasks;
DROP TRIGGER IF EXISTS awcms_crm_follow_up_notifications_no_delete
  ON awcms_crm_follow_up_notifications;
DROP TRIGGER IF EXISTS awcms_crm_follow_up_task_actions_immutable
  ON awcms_crm_follow_up_task_actions;

CREATE TRIGGER awcms_crm_follow_up_task_actions_immutable
  BEFORE UPDATE ON awcms_crm_follow_up_task_actions
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_immutable_row_guard();

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_tasks_delete_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.status NOT IN ('completed', 'cancelled')
     OR OLD.terminal_at IS NULL
     OR OLD.terminal_at >= now() - interval '365 days' THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: a task is deleted only by retention, once closed for the whole window'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

CREATE TRIGGER awcms_crm_follow_up_tasks_delete_floor
  BEFORE DELETE ON awcms_crm_follow_up_tasks
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_tasks_delete_floor();

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_task_actions_delete_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM awcms_crm_follow_up_tasks t
     WHERE t.tenant_id = OLD.tenant_id
       AND t.id = OLD.task_id
       AND t.status IN ('completed', 'cancelled')
       AND t.terminal_at < now() - interval '365 days'
  ) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: an action is deleted only with its task, by retention'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

CREATE TRIGGER awcms_crm_follow_up_task_actions_delete_floor
  BEFORE DELETE ON awcms_crm_follow_up_task_actions
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_task_actions_delete_floor();

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_notifications_delete_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.status = 'pending'
     OR OLD.terminal_at IS NULL
     OR OLD.terminal_at >= now() - interval '365 days'
     OR NOT EXISTS (
       SELECT 1 FROM awcms_crm_follow_up_tasks t
        WHERE t.tenant_id = OLD.tenant_id
          AND t.id = OLD.task_id
          AND t.status IN ('completed', 'cancelled')
          AND t.terminal_at < now() - interval '365 days'
     ) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: a notification is deleted only with its closed task, by retention, once settled for the whole window'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

CREATE TRIGGER awcms_crm_follow_up_notifications_delete_floor
  BEFORE DELETE ON awcms_crm_follow_up_notifications
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_notifications_delete_floor();

-- ---------------------------------------------------------------------------
-- The worker's DELETE, under RESTRICTIVE per-row floors (same predicates as the
-- triggers above, so a role-bypassing trigger and a policy agree).
-- ---------------------------------------------------------------------------
GRANT DELETE ON awcms_crm_follow_up_tasks TO awcms_worker;
GRANT DELETE ON awcms_crm_follow_up_task_actions TO awcms_worker;
GRANT DELETE ON awcms_crm_follow_up_notifications TO awcms_worker;

DROP POLICY IF EXISTS awcms_crm_follow_up_tasks_worker_retention_floor
  ON awcms_crm_follow_up_tasks;

CREATE POLICY awcms_crm_follow_up_tasks_worker_retention_floor
  ON awcms_crm_follow_up_tasks
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    status IN ('completed', 'cancelled')
    AND terminal_at < now() - interval '365 days'
  );

DROP POLICY IF EXISTS awcms_crm_follow_up_task_actions_worker_retention_floor
  ON awcms_crm_follow_up_task_actions;

CREATE POLICY awcms_crm_follow_up_task_actions_worker_retention_floor
  ON awcms_crm_follow_up_task_actions
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    EXISTS (
      SELECT 1
      FROM awcms_crm_follow_up_tasks t
      WHERE t.tenant_id = awcms_crm_follow_up_task_actions.tenant_id
        AND t.id = awcms_crm_follow_up_task_actions.task_id
        AND t.status IN ('completed', 'cancelled')
        AND t.terminal_at < now() - interval '365 days'
    )
  );

DROP POLICY IF EXISTS awcms_crm_follow_up_notifications_worker_retention_floor
  ON awcms_crm_follow_up_notifications;

CREATE POLICY awcms_crm_follow_up_notifications_worker_retention_floor
  ON awcms_crm_follow_up_notifications
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    status <> 'pending'
    AND terminal_at < now() - interval '365 days'
    AND EXISTS (
      SELECT 1
      FROM awcms_crm_follow_up_tasks t
      WHERE t.tenant_id = awcms_crm_follow_up_notifications.tenant_id
        AND t.id = awcms_crm_follow_up_notifications.task_id
        AND t.status IN ('completed', 'cancelled')
        AND t.terminal_at < now() - interval '365 days'
    )
  );

-- The purge's own paths: (tenant, terminal_at) over what it may remove.
CREATE INDEX IF NOT EXISTS awcms_crm_follow_up_tasks_retention_idx
  ON awcms_crm_follow_up_tasks (tenant_id, terminal_at)
  WHERE status IN ('completed', 'cancelled');

CREATE INDEX IF NOT EXISTS awcms_crm_follow_up_notifications_retention_idx
  ON awcms_crm_follow_up_notifications (tenant_id, terminal_at)
  WHERE status <> 'pending';
