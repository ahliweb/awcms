-- hr_workforce -- a granted erasure request deletes the person's location
-- verdicts (Issue #2402; ADR-0138, ADR-0142 and ADR-0108 amendments of
-- 27 December 2026, owner decision of the same day). Forward-only; sql/306 is
-- applied and is NOT edited.
--
-- ## What it adds
--
-- One function that the application role may call while it runs an approved
-- erasure. `awcms_app` still has no DELETE on the verdicts, and
-- `awcms_hr_erase_location_evidence` (sql/306) stays closed to it: that one
-- takes any employment and asks for no request.
--
-- The new function takes a person's account, not an employment, and refuses
-- unless
--
--   1. the tenant is the transaction's tenant;
--   2. a `full` erasure request about this account was approved IN THIS
--      TRANSACTION: `completed_at` is `now()`, the start of the transaction. The
--      application's own paths complete a request once, so an old one does not
--      pass;
--   3. no legal hold covers the verdicts. It takes the tenant's shared retention
--      lock first (`src/lib/database/tenant-retention-lock.ts`), so a hold cannot
--      be committed between the check and the deletion.
--
-- It then deletes the verdicts of EVERY employment of the person, ended and
-- soft-deleted ones included, through the function of sql/306.
--
-- ## What it does not stop
--
-- `awcms_app` has INSERT and UPDATE on the request ledger, so code that runs
-- arbitrary SQL as `awcms_app` can write a request first, or stamp an old one
-- with a new `completed_at`. The check stops a mistake in the application. The two-person rule is a CHECK of
-- the ledger (sql/125): `decided_by` is never `requested_by`.
--
-- The owner role reads the columns below and may execute the one function. It
-- has no DELETE, no write and no member.

-- 1. The owner role.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_hr_location_subject_eraser'
  ) THEN
    CREATE ROLE awcms_hr_location_subject_eraser
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_hr_location_subject_eraser
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO awcms_hr_location_subject_eraser;
GRANT SELECT (tenant_id, subject_tenant_user_id, request_type, status, scope,
              decided_by, completed_at)
  ON awcms_subject_requests TO awcms_hr_location_subject_eraser;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_hr_location_subject_eraser;
GRANT SELECT (tenant_id, id, identity_id)
  ON awcms_tenant_users TO awcms_hr_location_subject_eraser;
GRANT SELECT (tenant_id, id, profile_id)
  ON awcms_identities TO awcms_hr_location_subject_eraser;
GRANT SELECT (tenant_id, id, profile_id)
  ON awcms_hr_employments TO awcms_hr_location_subject_eraser;
GRANT EXECUTE ON FUNCTION awcms_hr_erase_location_evidence(uuid, uuid)
  TO awcms_hr_location_subject_eraser;

-- 2. The function.
CREATE OR REPLACE FUNCTION awcms_hr_erase_subject_location_evidence(
  p_tenant_id uuid,
  p_tenant_user_id uuid
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_count integer;
BEGIN
  IF v_context IS NULL OR p_tenant_id IS NULL
     OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'location verdicts are erased only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- `now()` is the start of the transaction: only an approval made in it counts.
  IF NOT EXISTS (
    SELECT 1 FROM awcms_subject_requests r
    WHERE r.tenant_id = p_tenant_id
      AND r.subject_tenant_user_id = p_tenant_user_id
      AND r.request_type = 'erasure'
      AND r.status = 'completed'
      AND r.scope = 'full'
      AND r.decided_by IS NOT NULL
      AND r.completed_at = now()
  ) THEN
    RAISE EXCEPTION 'no erasure request about this account was approved in this transaction'
      USING ERRCODE = '42501';
  END IF;

  -- The shared form of the tenant's retention lock: creating a hold takes the
  -- exclusive form, so none can appear until this transaction ends.
  PERFORM pg_advisory_xact_lock_shared(890417234, hashtext(p_tenant_id::text));

  IF EXISTS (
    SELECT 1 FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL
           OR h.descriptor_key = 'hr_workforce.attendance_location_evidence')
  ) THEN
    RAISE EXCEPTION 'a legal hold covers the location verdicts'
      USING ERRCODE = '55000';
  END IF;

  SELECT COALESCE(sum(awcms_hr_erase_location_evidence(p_tenant_id, e.id)), 0)::integer
    INTO v_count
    FROM awcms_tenant_users u
    JOIN awcms_identities i
      ON i.tenant_id = u.tenant_id AND i.id = u.identity_id
    JOIN awcms_hr_employments e
      ON e.tenant_id = i.tenant_id AND e.profile_id = i.profile_id
   WHERE u.tenant_id = p_tenant_id AND u.id = p_tenant_user_id;

  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_hr_erase_subject_location_evidence(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION awcms_hr_erase_subject_location_evidence(uuid, uuid)
  OWNER TO awcms_hr_location_subject_eraser;
GRANT EXECUTE ON FUNCTION awcms_hr_erase_subject_location_evidence(uuid, uuid)
  TO awcms_app;

COMMENT ON FUNCTION awcms_hr_erase_subject_location_evidence(uuid, uuid) IS
  '#2402 / ADR-0138, ADR-0142. Deletes every location verdict of one person in the transaction tenant and returns the count. Refuses unless a full erasure request about that account was approved in the same transaction, and while a legal hold covers the verdicts.';

COMMENT ON FUNCTION awcms_hr_erase_location_evidence(uuid, uuid) IS
  '#970 / ADR-0138 section 7. Deletes every location-evidence verdict of ONE employment in ONE tenant and returns the count. Not reachable from the request role. Executed by awcms_worker (an erasure run by an operator) and by the owner of awcms_hr_erase_subject_location_evidence (a granted erasure request, #2402). Tenant scoping relies on the caller''s own app.current_tenant_id (RLS FORCE, NOBYPASSRLS owner) plus p_tenant_id.';
