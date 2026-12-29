-- `hr_workforce` -- a reviewer may release the reason of one attendance
-- correction into the data export of the person it is about (Issue #2407,
-- ADR-0142 amendment, ADR-0201). Forward-only; `sql/198` is applied and is NOT
-- edited.
--
-- ## What is stored
--
-- Who declared that the reason reveals nobody else, and when. Both NULL (the
-- default, and the state of every existing row) means the export withholds the
-- reason. Taking the declaration back sets both to NULL again; the audit log
-- keeps both steps. The reason itself cannot change (`sql/198`), so a
-- declaration always speaks about the text that was read.
--
-- ## Why the step guard of `sql/198` is recreated
--
-- It refuses every UPDATE of a correction that is not a status move, so it now
-- fires for an UPDATE of the columns `sql/198` created and not for one that sets
-- only the two release columns. The function is unchanged. A column added to
-- this table later has to be put in that list or guarded by itself (a test
-- compares the list with the catalogue).

ALTER TABLE awcms_hr_attendance_corrections
  ADD COLUMN IF NOT EXISTS reason_released_by uuid,
  ADD COLUMN IF NOT EXISTS reason_released_at timestamptz;

ALTER TABLE awcms_hr_attendance_corrections
  ADD CONSTRAINT awcms_hr_attendance_corrections_reason_release_check
    CHECK ((reason_released_by IS NULL) = (reason_released_at IS NULL)),
  ADD CONSTRAINT awcms_hr_attendance_corrections_reason_released_by_fkey
    FOREIGN KEY (tenant_id, reason_released_by)
    REFERENCES awcms_tenant_users (tenant_id, id);

CREATE INDEX IF NOT EXISTS awcms_hr_attendance_corrections_released_by_idx
  ON awcms_hr_attendance_corrections (tenant_id, reason_released_by)
  WHERE reason_released_by IS NOT NULL;

DROP TRIGGER IF EXISTS awcms_hr_attendance_corrections_guard
  ON awcms_hr_attendance_corrections;

CREATE TRIGGER awcms_hr_attendance_corrections_guard
  BEFORE INSERT OR UPDATE OF
    id, tenant_id, employment_id, kind, target_event_id, proposed_kind,
    proposed_occurred_at, reason, status, workflow_instance_id, requested_by,
    subject_tenant_user_id, decided_by, decided_at, created_at, updated_at
  ON awcms_hr_attendance_corrections
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_guard_attendance_correction();

-- The release itself: never at insert, never by the person the correction is
-- about, and a standing declaration is not rewritten.
CREATE OR REPLACE FUNCTION awcms_hr_guard_correction_reason_release()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reason_released_at IS NOT NULL OR NEW.reason_released_by IS NOT NULL THEN
      RAISE EXCEPTION 'awcms_hr: a correction starts with its reason withheld'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.reason_released_at IS NULL AND NEW.reason_released_by IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.reason_released_at IS NOT NULL THEN
    IF (NEW.reason_released_by, NEW.reason_released_at)
       IS DISTINCT FROM (OLD.reason_released_by, OLD.reason_released_at) THEN
      RAISE EXCEPTION 'awcms_hr: HR_REASON_ALREADY_RELEASED' USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  -- The person it is about: the login linked at request time, the login linked
  -- now, and any login of the same profile.
  IF NEW.reason_released_by = NEW.subject_tenant_user_id
     OR EXISTS (
       SELECT 1
         FROM awcms_hr_employments e
        WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.employment_id
          AND (e.tenant_user_id = NEW.reason_released_by
               OR EXISTS (
                 SELECT 1
                   FROM awcms_tenant_users u
                   JOIN awcms_identities i
                     ON i.tenant_id = u.tenant_id AND i.id = u.identity_id
                  WHERE u.tenant_id = NEW.tenant_id
                    AND u.id = NEW.reason_released_by
                    AND i.profile_id = e.profile_id))
     ) THEN
    RAISE EXCEPTION 'awcms_hr: HR_REASON_SELF_RELEASE' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER awcms_hr_attendance_corrections_reason_release_guard
  BEFORE INSERT OR UPDATE OF reason_released_by, reason_released_at
  ON awcms_hr_attendance_corrections
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_guard_correction_reason_release();

COMMENT ON COLUMN awcms_hr_attendance_corrections.reason_released_at IS
  'Issue #2407. When a reviewer declared that the reason reveals nobody else, so that the person''s data export may carry it. NULL: withheld.';
