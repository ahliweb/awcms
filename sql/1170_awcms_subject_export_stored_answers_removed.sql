-- Issue #2417, owner decision of 27 December 2026. Amends nothing in sql/009.
--
-- Before this release the stored Idempotency-Key answer of a subject-access
-- export kept the exported rows. An erasure does not reach this table, so those
-- answers are deleted once, here. They are temporary copies of an answer, not
-- the data itself. An old request repeated afterwards is a new export and is
-- recorded again.
--
-- The table is FORCE ROW LEVEL SECURITY, so even the owner is subject to the
-- tenant policy, and this delete is deliberately tenant-wide: FORCE is dropped
-- for the duration and restored in the same transaction (the pattern of
-- `sql/018`, `sql/103` and `sql/236`). The ALTER TABLE takes ACCESS EXCLUSIVE,
-- so no session observes the table while FORCE is off.
--
-- The CHECK keeps it that way: from here on the export scope stores a receipt
-- only. An instance that still runs the previous release during a rolling
-- upgrade has its export refused (and rolled back) rather than stored whole.
--
-- The delete and the CHECK's validation hold ACCESS EXCLUSIVE on the table:
-- idempotent writes wait. The table is small relative to the business tables,
-- but run the migration in a quiet window on a very large installation.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_idempotency_keys NO FORCE ROW LEVEL SECURITY;

DELETE FROM awcms_idempotency_keys
 WHERE request_scope = 'data_lifecycle_subject_export';

DO $awcms_1170$
BEGIN
  IF EXISTS (
    SELECT 1 FROM awcms_idempotency_keys
     WHERE request_scope = 'data_lifecycle_subject_export'
  ) THEN
    RAISE EXCEPTION
      'sql/1170: stored subject export answers remain after the delete';
  END IF;
END
$awcms_1170$;

ALTER TABLE awcms_idempotency_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE awcms_idempotency_keys
  ADD CONSTRAINT awcms_idempotency_keys_export_receipt_only
  CHECK (
    request_scope <> 'data_lifecycle_subject_export'
    OR (
      jsonb_typeof(response_body) = 'object'
      AND NOT (
        jsonb_path_exists(response_body, '$.data.tables[*].rows[*]')
        OR jsonb_path_exists(response_body, '$.data.tables[*].actorStampedRows[*]')
        OR jsonb_path_exists(response_body, '$.data.request.reason')
      )
    )
  );
