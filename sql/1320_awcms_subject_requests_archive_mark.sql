-- Issue #2463 (ADR-0203 section 6): data-subject request records wait while the
-- processing of the person they are about is restricted.
--
-- The table is archived before it is purged, and the archive remembered one
-- point in time: a row that may not go held back every younger one. So the
-- archive now marks each row it has written. The purge deletes marked rows
-- only, and a held row is skipped by itself.
--
-- A row archived before this migration has no mark. It is written to the
-- archive once more before it is purged.

ALTER TABLE awcms_subject_requests
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

COMMENT ON COLUMN awcms_subject_requests.archived_at IS
  'When data-lifecycle:archive-purge wrote the row to the archive (Issue #2463). Only a marked row is purged.';

-- The worker may set the mark and nothing else.
GRANT UPDATE (archived_at) ON awcms_subject_requests TO awcms_worker;

-- The mark is the archive job's alone. The application role writes the other
-- columns of this table, so the mark is kept from it by a guard rather than by
-- column grants.
CREATE OR REPLACE FUNCTION awcms_subject_requests_archive_mark_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user = 'awcms_app'
     AND NEW.archived_at IS DISTINCT FROM
         (CASE WHEN TG_OP = 'UPDATE' THEN OLD.archived_at END) THEN
    RAISE EXCEPTION 'only the archive job marks a data-subject request as archived'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_subject_requests_archive_mark_guard
  ON awcms_subject_requests;
CREATE TRIGGER awcms_subject_requests_archive_mark_guard
  BEFORE INSERT OR UPDATE OF archived_at
  ON awcms_subject_requests
  FOR EACH ROW EXECUTE FUNCTION awcms_subject_requests_archive_mark_guard();

-- The database floor: the worker never deletes a record that was not archived,
-- one that still waits for a decision, or one younger than the shortest
-- retention of the descriptor (730 days).
DROP POLICY IF EXISTS awcms_subject_requests_worker_retention_floor
  ON awcms_subject_requests;
CREATE POLICY awcms_subject_requests_worker_retention_floor
  ON awcms_subject_requests AS RESTRICTIVE FOR DELETE TO awcms_worker
  USING (
    archived_at IS NOT NULL
    AND status <> 'pending_approval'
    AND created_at < now() - interval '730 days'
  );

-- The guard of a retention proposal (sql/1193, body of sql/1250) reads tables
-- the worker may not read, and it judges a change of the four columns below
-- only. Naming them keeps it off the mark; its body does not change.
DROP TRIGGER IF EXISTS awcms_subject_requests_erasure_notice_guard
  ON awcms_subject_requests;
CREATE TRIGGER awcms_subject_requests_erasure_notice_guard
  BEFORE INSERT OR UPDATE OF status, origin, tenant_id, subject_tenant_user_id
  ON awcms_subject_requests
  FOR EACH ROW EXECUTE FUNCTION awcms_subject_requests_erasure_notice_guard();
