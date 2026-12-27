-- hr_workforce -- stored clock-in answers lose their copy of the location verdict
-- (Issue #2402; follows the owner decision of 27 December 2026 for #2417: old
-- copies go at the upgrade).
--
-- Before this release the stored Idempotency-Key answer of a clock-in held
-- `data.locationVerdict`. An erasure does not reach this table. Only that field
-- is removed, for that scope. The rest of the answer stays, so a repeated clock-in
-- is still recognized and records nothing twice; the verdict in the answer is read
-- from `awcms_hr_attendance_location_evidence`.
--
-- There is no CHECK that keeps the field away. An instance that still runs the
-- previous release would then refuse every clock-in. It stores no new verdict,
-- because sql/1161 has turned the switches off. A clock-in that began before
-- that is waited for: it has already read this table, and ALTER TABLE takes
-- ACCESS EXCLUSIVE.
--
-- FORCE is lifted for the one statement, in this transaction, as in sql/236 and
-- sql/1170: the migration owner is bound by row security and has no tenant here.

ALTER TABLE awcms_idempotency_keys NO FORCE ROW LEVEL SECURITY;

UPDATE awcms_idempotency_keys
   SET response_body = response_body #- '{data,locationVerdict}'
 WHERE request_scope = 'hr_workforce_attendance_event_create'
   AND response_body #> '{data,locationVerdict}' IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM awcms_idempotency_keys
    WHERE request_scope = 'hr_workforce_attendance_event_create'
      AND response_body #> '{data,locationVerdict}' IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'sql/1162: a stored clock-in answer still holds a location verdict';
  END IF;
END
$$;

ALTER TABLE awcms_idempotency_keys FORCE ROW LEVEL SECURITY;
