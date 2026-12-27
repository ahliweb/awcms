-- Issue #1447 — raise the floor below which a tax snapshot cannot be deleted.
--
-- A tax snapshot is a financial record. The owner decision of 27 December 2026
-- keeps such records for 10 years counted from the END of the financial year
-- (the project's own reading of the law, not legal advice), which is up to 4018
-- days after the row was written. `sql/172` allowed a delete after 1826 days.
--
-- The same number is the minimum and the default of the `tax.snapshots`
-- descriptor (`src/modules/_shared/financial-record-retention.ts`), which is what
-- the purge takes its cutoff from, so code that runs before this migration does
-- not purge earlier either. Code older than that descriptor, run after it, has
-- its delete refused here.
--
-- Only the function body changes: the trigger of `sql/172` stays, and the
-- search_path pin of `sql/296` is repeated because CREATE OR REPLACE resets it.
-- The BEGIN/END are PL/pgSQL block delimiters, not transaction control.
CREATE OR REPLACE FUNCTION awcms_tax_snapshots_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $awcms_tax_snapshots_immutable$
BEGIN
  IF TG_OP = 'DELETE'
     AND OLD.created_at < now() - interval '4018 days' THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION
    'awcms_tax_snapshots row % is append-only (ADR-0127): a correction is a reversal, not an edit',
    OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$awcms_tax_snapshots_immutable$;
