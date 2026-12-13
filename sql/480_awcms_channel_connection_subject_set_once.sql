-- channel_accounts -- make "a connection subject is set once" a property of the
-- COLUMN, not of one role (Issue #2063 item 4; review of PR #2060, finding S3).
--
-- ## What was already true, and what was not
--
-- `external_subject_id` (sql/478) is the column the unclaimed-connection sweep
-- rests on, and the retention floor with it: a row leaves the sweep's predicate
-- the moment the column goes back to NULL. Four BEFORE UPDATE guards already
-- refuse to let it move -- sql/479, sql/482, sql/670 and sql/830 -- and the
-- definer of sql/999 raises 23514 when asked to change a subject that is
-- already set.
--
-- Every one of those acts for `awcms_social_token` alone. A different writer --
-- a future role, a job that runs as the table owner, a hand-written UPDATE in a
-- maintenance window -- met nothing. No code path does this today (verified:
-- no UPDATE of the column anywhere in `src/`, no migration backfills or clears
-- it, and sql/320 makes `revoked` terminal), so this closes residual risk
-- rather than a defect.
--
-- ## Why the condition is in the FUNCTION, not in a WHEN clause
--
-- `WHEN (OLD.external_subject_id IS NOT NULL AND ...)` would read better and
-- fire less often. It is also the one spelling that fails UNSAFELY: strip the
-- WHEN clause and a body that raises unconditionally would refuse the NULL ->
-- value binding that sql/999 exists to perform, breaking every Instagram
-- activation. With the condition in the body, a stripped `UPDATE OF` or a
-- dropped WHEN only makes the trigger fire more often than it needs to, and it
-- still refuses exactly the forbidden transition. `security:readiness` pins the
-- body byte-exact; it does not yet pin a WHEN clause (Issue #1937).
--
-- ## Scope
--
-- `IS DISTINCT FROM` covers the clearing case: value -> NULL is refused too,
-- because that is the transition that lifts a row out of the retention floor.
-- NULL -> value stays open, which is the binding itself.
--
-- SECURITY INVOKER (the default) on purpose: this function must be able to
-- refuse, never to gain privileges.
--
-- An operator who must genuinely correct a subject disables this trigger in a
-- migration of its own. That is deliberate: a recorded, reviewable act instead
-- of a role carve-out that quietly reopens the hole this file closes.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_channel_connection_subject_set_once()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.external_subject_id IS NOT NULL
     AND NEW.external_subject_id IS DISTINCT FROM OLD.external_subject_id THEN
    RAISE EXCEPTION
      'awcms_channel_provider_connections.external_subject_id is set once and never changed'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_subject_set_once
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_subject_set_once
  BEFORE UPDATE OF external_subject_id ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_connection_subject_set_once();

COMMENT ON FUNCTION awcms_channel_connection_subject_set_once() IS
  'Issue #2063 item 4: refuses any change to a non-NULL external_subject_id, for every writer. NULL -> value (the sql/999 binding) stays open.';
