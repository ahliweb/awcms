-- Issue #1818 / ADR-0185 slice S1 (expand) -- a completion clock on a workflow
-- instance that no writer can set. Forward-only; applied migrations are NOT
-- edited. Nothing in this slice deletes anything.
--
-- ## Why
--
-- The owner's retention table (Issue #1397) says workflow records live 24 months
-- AFTER THE INSTANCE COMPLETES. An instance had no completion timestamp: the
-- engine writes `updated_at = now()` in its terminal UPDATE, with the
-- APPLICATION's clock, as `awcms_app`. A retention floor resting on that value
-- would sit on a column the role it protects against can write: whoever could
-- back-date a verdict could make approval evidence purge-eligible early.
--
-- ## What this adds
--
--   * `completed_at timestamptz`, NULL until the instance finishes;
--   * a BEFORE INSERT OR UPDATE trigger that stamps it with `clock_timestamp()`
--     when (and only when) a row moves from `pending` to `approved`, `rejected`
--     or `cancelled`. A value the caller supplied on that UPDATE is OVERWRITTEN;
--     on INSERT and on every other transition a non-NULL or changed value is
--     REFUSED. The engine does not write the column and a client cannot;
--   * a CHECK so that, even with the trigger disabled, only a finished instance
--     carries a value;
--   * the partial index the oldest-first purge scan (S2) reads.
--
-- ## Legacy rows are not touched
--
-- A terminal row accepts NO update (sql/252, sql/301), so there is nothing to
-- backfill and no window is opened to do it. Eligibility (S1 function, sql/759)
-- reads `COALESCE(completed_at, updated_at)`: for a row finished before this
-- migration `updated_at` is frozen, so it is as good as it will ever be, but it
-- was written with the application's clock and is UNVERIFIABLE now. Recorded as
-- a limitation in ADR-0185 section 3.
--
-- The trigger sorts BEFORE `awcms_workflow_instances_guard` (name order), so the
-- stamp is in place when the guard runs; the guard itself is not edited here.

ALTER TABLE awcms_workflow_instances
  ADD COLUMN IF NOT EXISTS completed_at timestamptz;

COMMENT ON COLUMN awcms_workflow_instances.completed_at IS
  'Issue #1818, ADR-0185. The instant the instance reached approved, rejected or cancelled, stamped by awcms_workflow_instances_completed_clock with clock_timestamp(); no writer can set it. NULL while pending and for every instance that finished before sql/755 (their clock is updated_at, application-supplied and unverifiable).';

ALTER TABLE awcms_workflow_instances
  DROP CONSTRAINT IF EXISTS awcms_workflow_instances_completed_at_status_check;
ALTER TABLE awcms_workflow_instances
  ADD CONSTRAINT awcms_workflow_instances_completed_at_status_check
  CHECK (completed_at IS NULL
         OR status IN ('approved', 'rejected', 'cancelled')) NOT VALID;
ALTER TABLE awcms_workflow_instances
  VALIDATE CONSTRAINT awcms_workflow_instances_completed_at_status_check;

CREATE OR REPLACE FUNCTION awcms_workflow_instances_completed_clock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_INSTANCE_COMPLETED_AT: completed_at is stamped by the database when an instance finishes and cannot be supplied'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF OLD.status = 'pending'
     AND NEW.status IN ('approved', 'rejected', 'cancelled') THEN
    NEW.completed_at := clock_timestamp();

    RETURN NEW;
  END IF;

  IF NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION
      'awcms_workflow: WORKFLOW_INSTANCE_COMPLETED_AT: completed_at is stamped once, when the instance finishes, and never changes'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_workflow_instances_completed_clock
  ON awcms_workflow_instances;
CREATE TRIGGER awcms_workflow_instances_completed_clock
  BEFORE INSERT OR UPDATE ON awcms_workflow_instances
  FOR EACH ROW EXECUTE FUNCTION awcms_workflow_instances_completed_clock();

-- The oldest-first scan of finished instances per tenant (the purge candidate
-- list of S2): only terminal rows, ordered by the clock eligibility reads.
CREATE INDEX IF NOT EXISTS awcms_workflow_instances_purge_scan_idx
  ON awcms_workflow_instances
    (tenant_id, (COALESCE(completed_at, updated_at)), id)
  WHERE status IN ('approved', 'rejected', 'cancelled');
