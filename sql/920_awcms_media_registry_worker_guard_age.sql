-- media_library -- bind the AGE of an upload session to the worker's status guard
-- (Issue #1841, LOW-4 of the independent audit of PR #1840 / Issue #1819).
-- Forward-only: `sql/870` is applied and is NOT edited; this file replaces the
-- function body it created and leaves the trigger, the column grant and the
-- DELETE floors as they are.
--
-- ## What was missing
--
-- The guard of `sql/870` let `awcms_worker` move `pending_upload`/`uploaded` ->
-- `failed` on any row that was not soft-deleted, whatever its age. The job only
-- ever does so after `NEWS_MEDIA_R2_PENDING_TTL_MINUTES`, but a compromised
-- worker could fail an upload session that is still running, and then delete the
-- `failed` row through the second branch of the DELETE floor. The damage was
-- bounded to a session in flight (a verified or attached object can never be
-- failed by this role), and it is still a clean narrowing of what the role could
-- do before `sql/870`; this closes the remaining gap.
--
-- ## The bound, and why it is one hour
--
-- A session cannot be in flight for longer than its presigned URL lives, and the
-- configuration refuses to accept a presigned TTL above 3600 seconds
-- (`NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS`). So the database may say, on
-- its own clock and on a column the worker cannot write (`created_at` is not in
-- the column grant of `sql/870`), that a row is failed only when it is more than
-- one hour old. The operator's `NEWS_MEDIA_R2_PENDING_TTL_MINUTES` stays a
-- softer, per-deployment age on top of that: the application now treats a value
-- below 65 as 65 (`NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES`: the hour plus five
-- minutes of clock skew between the job and the database, whose `now()` the
-- guard reads), because a smaller one would make the job's claim run into this
-- guard instead of being skipped.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_news_media_objects_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       NEW.status = 'failed'
       AND OLD.status IN ('pending_upload', 'uploaded')
       AND OLD.deleted_at IS NULL
       AND OLD.created_at < now() - interval '1 hour'
     ) THEN
    RAISE EXCEPTION 'the media reconciliation may only fail an upload session that never completed and is more than one hour old'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_news_media_objects_worker_guard() IS
  'Issue #1819/#1841 - for awcms_worker ONLY: status may only move pending_upload/uploaded -> failed on a row that is not soft-deleted AND was created more than one hour ago (the longest a presigned upload can be in flight). Keeps the failed-row DELETE branch from reaching a live object or a running upload session. Pinned exactly by security:readiness.';
