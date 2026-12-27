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
-- Only a real copy is touched: a verdict is a JSON string. A clock-in without
-- one stored `null`. Those rows keep the field: it holds no verdict, and a
-- replay replaces it anyway. So the update writes few rows.
--
-- A CHECK could refuse a copy and allow `null`. It is left out on purpose: the
-- previous release would then lose the whole clock-in, and attendance matters more
-- than a temporary copy.
--
-- What this does not prevent: an instance of the previous release, with a switch
-- that somebody turned on again after sql/1161, still stores a copy. It leaves
-- with the retention of this table. A clock-in under way that has already read
-- this table is waited for; one that has not is not, and it runs after this file.
--
-- The table is scanned under ACCESS EXCLUSIVE, so idempotent writes wait. Run the
-- migration in a quiet moment on a very large installation, as with sql/1170.
--
-- FORCE is lifted for the one statement, in this transaction, as in sql/236 and
-- sql/1170: the migration owner is bound by row security and has no tenant here.

ALTER TABLE awcms_idempotency_keys NO FORCE ROW LEVEL SECURITY;

UPDATE awcms_idempotency_keys
   SET response_body = response_body #- '{data,locationVerdict}'
 WHERE request_scope = 'hr_workforce_attendance_event_create'
   AND jsonb_typeof(response_body #> '{data,locationVerdict}') = 'string';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM awcms_idempotency_keys
    WHERE request_scope = 'hr_workforce_attendance_event_create'
      AND jsonb_typeof(response_body #> '{data,locationVerdict}') = 'string'
  ) THEN
    RAISE EXCEPTION 'sql/1162: a stored clock-in answer still holds a location verdict';
  END IF;
END
$$;

ALTER TABLE awcms_idempotency_keys FORCE ROW LEVEL SECURITY;
