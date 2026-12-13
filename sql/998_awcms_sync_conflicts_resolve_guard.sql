-- sync_storage -- a resolved conflict is final, and its clock is the database's
-- (Issue #1695, security audit M-1 of PR #1951; companion of `sql/990`,
-- `sql/991`, `sql/997`).
--
-- ## What was open
--
-- The worker may delete a conflict only when `status = 'resolved'` and
-- `resolved_at` is older than 90 days (the RESTRICTIVE floor of `sql/990`).
-- Both columns are written by the resolve endpoint as `awcms_app`, and
-- `awcms_app` holds UPDATE on the table (`sql/019`; the endpoint needs it). So
-- the runtime role could run, on an OPEN conflict,
--
--     UPDATE awcms_sync_conflicts
--        SET status = 'resolved', resolved_at = now() - interval '100 days'
--
-- (shown on PostgreSQL 18.7 by the audit) and the next nightly worker pass
-- would delete it. "An open conflict is never deleted" held against the
-- worker, not against the runtime role.
--
-- ## The guard
--
-- A BEFORE UPDATE FOR EACH ROW trigger, keyed on the runtime role and its
-- members (`pg_has_role(current_user, 'awcms_app', 'USAGE')`, the test a
-- `TO awcms_app` grant applies), superusers aside:
--
--   (a) a row whose STORED status is already `resolved` is not updated again.
--       The resolve endpoint already answers 409 for one; this makes it the
--       database's rule, so a resolved row cannot be re-pointed (its
--       `resolved_at` moved, its status reopened and resolved again).
--   (b) a row that becomes `resolved` must carry `resolved_at = now()`, the
--       transaction clock. A past stamp (the back-dating) and a future one are
--       both refused. The endpoint writes SQL `now()` (changed in the same PR;
--       it used the application's clock before), so both sides are the same
--       microsecond value and no legitimate resolution is refused.
--
-- The guard sees `OLD.status`, the stored value, not anything the statement
-- supplies: `SET status = 'open'` on a resolved row is refused by (a), and a
-- row cannot be "reopened to be resolved again with an old clock".
--
-- ## Where it does not bind (the same rule as the other guards)
--
-- A session that is not `awcms_app` or a member (the table owner, a superuser,
-- a single-role deployment whose runtime URL is the owner) is outside the
-- trigger. `awcms_worker` has no UPDATE grant at all (`sql/990`). The trigger is
-- a function of the session role, so it is an INVOKER function with a pinned
-- `search_path`; `security:readiness` pins the body, the attributes and that no
-- other trigger fires on the table (`GUARDED_TABLE_TRIGGER_SETS`).
--
-- INSERT is not guarded: the push endpoint creates every conflict `open`, and a
-- row the caller creates itself is not someone else's data.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_sync_conflicts_resolve_guard()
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

  IF OLD.status = 'resolved' THEN
    RAISE EXCEPTION 'a resolved sync conflict is final'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'resolved' AND NEW.resolved_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a sync conflict is resolved at the database clock, now'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_sync_conflicts_resolve_guard
  ON awcms_sync_conflicts;

CREATE TRIGGER awcms_sync_conflicts_resolve_guard
  BEFORE UPDATE ON awcms_sync_conflicts
  FOR EACH ROW
  EXECUTE FUNCTION awcms_sync_conflicts_resolve_guard();
