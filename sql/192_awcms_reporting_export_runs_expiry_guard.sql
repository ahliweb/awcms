-- reporting -- the runtime role cannot move an export run's retention clock
-- backward (Issue #2091; companion of `sql/191`, precedent `sql/998`,
-- `sql/990`/`sql/991`, audit M-1 of PR #1951).
--
-- ## What was open
--
-- `sql/191` lets `awcms_worker` delete an export run only when
-- `expires_at < now() - interval '1 day'` (a RESTRICTIVE `FOR DELETE` policy).
-- The worker has no UPDATE, so it cannot move that clock. `awcms_app` does hold
-- UPDATE on the table (`sql/019` granted it on every table; the data-subject
-- erasure path severs `requested_by` with an UPDATE and needs it), so the
-- runtime role could run, for its own tenant,
--
--     UPDATE awcms_reporting_export_runs SET expires_at = now() - interval '30 days'
--
-- and the next worker pass would delete the row and its artifact file earlier
-- than the advertised retention window, leaving no trace that the clock was
-- moved. Scoped to the caller's own tenant by RLS, so not cross-tenant; severity
-- low. "A run is never deleted before its window" held against the worker, not
-- against the runtime role.
--
-- ## The guard
--
-- A BEFORE UPDATE OF expires_at FOR EACH ROW trigger, keyed on the runtime role
-- and its members (`pg_has_role(current_user, 'awcms_app', 'USAGE')`, the test a
-- `TO awcms_app` grant applies), superusers aside, exactly like `sql/998`. For
-- such a session an UPDATE that names `expires_at` must move it FORWARD:
--
--   * value -> earlier value: refused (23514). This is the back-dating.
--   * value -> NULL: refused (23514). `sql/191` never lets the worker delete a
--     row whose `expires_at` is NULL (a NULL comparison is not true), so
--     clearing the clock would be a way to keep the artifact file and the row
--     past the advertised window. NULL is therefore treated as "no clock yet",
--     never as "a later clock", and a stamped clock cannot be unstamped.
--   * NULL -> value: allowed only when the new value is not in the past
--     (`>= now()`). A failed run carries NULL and is out of the worker's reach;
--     stamping it with a past value would make it due at once, which is the
--     same back-dating by another route. No code path does this today (the
--     clock is written once, by the INSERT of `generateExportRun`).
--   * value -> same or later value: allowed.
--
-- The trigger fires only when the statement names `expires_at`
-- (`UPDATE OF expires_at`), so the erasure path (`SET requested_by = NULL`) and
-- every other column are untouched. The guard compares `OLD` (the stored row)
-- with `NEW`, never anything the statement merely supplies, and uses `now()`,
-- the transaction clock, as `sql/998` does.
--
-- ## Where it does not bind (the same rule as the other guards)
--
-- A session that is not `awcms_app` or a member (the table owner, a superuser, a
-- single-role deployment whose runtime URL is the owner) is outside the
-- trigger; `awcms_worker` has no UPDATE grant at all. INSERT is not guarded: the
-- row's clock is born with the row, written by the caller that creates it, and
-- no role gains a way to move an EXISTING clock. The trigger function is a
-- function of the session role, so it is SECURITY INVOKER with a pinned
-- `search_path`; `security:readiness` pins the body, the attributes, the event,
-- the `UPDATE OF expires_at` column list, the absence of a WHEN condition, and
-- that no other trigger fires on the table (`GUARDED_TABLE_TRIGGER_SETS`).
--
-- Not changed here: the UPDATE privilege of `awcms_app` (the erasure path needs
-- it), and the retention window itself.
--
-- Forward-only; `sql/015` and `sql/191` are applied and are NOT edited. The
-- number 192 is the next free one above `sql/191` (the runner orders numerically,
-- `scripts/lib/migrations.ts`), so the table and the floor exist when this runs.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_reporting_export_runs_expiry_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NOT pg_has_role(current_user, 'awcms_app', 'USAGE')
     OR EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     ) THEN
    RETURN NEW;
  END IF;

  IF OLD.expires_at IS NOT NULL
     AND (NEW.expires_at IS NULL OR NEW.expires_at < OLD.expires_at) THEN
    RAISE EXCEPTION 'an export run expiry cannot be moved backward or cleared'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.expires_at IS NULL
     AND NEW.expires_at IS NOT NULL
     AND NEW.expires_at < now() THEN
    RAISE EXCEPTION 'an export run expiry cannot be stamped in the past'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_reporting_export_runs_expiry_guard
  ON awcms_reporting_export_runs;

CREATE TRIGGER awcms_reporting_export_runs_expiry_guard
  BEFORE UPDATE OF expires_at ON awcms_reporting_export_runs
  FOR EACH ROW
  EXECUTE FUNCTION awcms_reporting_export_runs_expiry_guard();
