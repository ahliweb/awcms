-- Issue #2403, ADR-0203. One row per request to restrict the processing of one
-- person's data, in one tenant.
--
-- The person is a profile: every employment and every account has one. The row
-- records each step with who and when. A step is never undone or rewritten; a new
-- request is a new row. A row is kept: no role of the application can delete it.
--
-- Nothing reads this table by itself. What stops for a restricted person is the
-- list in src/modules/data-lifecycle/domain/processing-coverage.ts.
--
-- Additive: one table with a guard on its steps, one guard on awcms_profiles that
-- only looks when a profile is merged into another, and column grants.

CREATE TABLE IF NOT EXISTS awcms_processing_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  profile_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'requested',
  -- When the request reached the tenant: the 72 hours count from here.
  received_at timestamptz NOT NULL,
  request_note text NOT NULL,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  -- The processing that goes on for this person: {"<processing>": "<ground>"}.
  continues jsonb NOT NULL DEFAULT '{}'::jsonb,
  refusal_ground text,
  close_cause text,
  informed_by uuid,
  informed_at timestamptz,
  lifted_by uuid,
  lifted_at timestamptz,
  lift_cause text,
  lift_reason text,
  CONSTRAINT awcms_processing_restrictions_profile_fkey
    FOREIGN KEY (tenant_id, profile_id)
    REFERENCES awcms_profiles (tenant_id, id),
  CONSTRAINT awcms_processing_restrictions_recorded_by_fkey
    FOREIGN KEY (tenant_id, recorded_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_processing_restrictions_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_processing_restrictions_informed_by_fkey
    FOREIGN KEY (tenant_id, informed_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_processing_restrictions_lifted_by_fkey
    FOREIGN KEY (tenant_id, lifted_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_processing_restrictions_status_check
    CHECK (status IN ('requested', 'applied', 'refused', 'closed', 'lifted')),
  CONSTRAINT awcms_processing_restrictions_received_check
    CHECK (received_at <= created_at),
  CONSTRAINT awcms_processing_restrictions_decided_check
    CHECK (
      (status = 'requested')
        = (decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL)
      AND (decided_by IS NULL) = (decided_at IS NULL)
      AND (decided_by IS NULL) = (decision_reason IS NULL)
    ),
  CONSTRAINT awcms_processing_restrictions_continues_check
    CHECK (
      jsonb_typeof(continues) = 'object'
      AND (continues = '{}'::jsonb OR status IN ('applied', 'lifted'))
    ),
  -- UU PDP Pasal 41(2): the only three grounds to refuse.
  CONSTRAINT awcms_processing_restrictions_refusal_check
    CHECK (
      (status = 'refused') = (refusal_ground IS NOT NULL)
      AND (refusal_ground IS NULL OR refusal_ground IN
        ('law_forbids', 'safety_of_others', 'written_agreement'))
    ),
  CONSTRAINT awcms_processing_restrictions_close_check
    CHECK (
      (status = 'closed') = (close_cause IS NOT NULL)
      AND (close_cause IS NULL OR close_cause IN
        ('withdrawn', 'identity_not_verified'))
    ),
  CONSTRAINT awcms_processing_restrictions_informed_check
    CHECK (
      (informed_by IS NULL) = (informed_at IS NULL)
      AND (informed_at IS NULL OR informed_at >= decided_at)
    ),
  CONSTRAINT awcms_processing_restrictions_lifted_check
    CHECK (
      (status = 'lifted') = (lifted_at IS NOT NULL)
      AND (lifted_by IS NULL) = (lifted_at IS NULL)
      AND (lift_reason IS NULL) = (lifted_at IS NULL)
      AND (lift_cause IS NULL) = (lifted_at IS NULL)
      AND (lift_cause IS NULL OR lift_cause IN ('person_ended', 'ground_ended'))
    ),
  CONSTRAINT awcms_processing_restrictions_text_check
    CHECK (
      char_length(request_note) BETWEEN 8 AND 2000
      AND (decision_reason IS NULL OR char_length(decision_reason) BETWEEN 8 AND 2000)
      AND (lift_reason IS NULL OR char_length(lift_reason) BETWEEN 8 AND 2000)
    )
);

-- At most one request or restriction in force per person. Also the path of the
-- question "is this person restricted?".
CREATE UNIQUE INDEX IF NOT EXISTS awcms_processing_restrictions_open_key
  ON awcms_processing_restrictions (tenant_id, profile_id)
  WHERE status IN ('requested', 'applied');

-- The history of one person, also for the subject-data export.
CREATE INDEX IF NOT EXISTS awcms_processing_restrictions_tenant_profile_idx
  ON awcms_processing_restrictions (tenant_id, profile_id);

ALTER TABLE awcms_processing_restrictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_processing_restrictions FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_processing_restrictions_tenant_isolation
  ON awcms_processing_restrictions
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- The only steps: requested -> applied | refused | closed, and applied -> lifted.
-- The mark that the person was told is set once, after the decision. Each step may
-- write its own columns; every other column has to stay as it is.
CREATE OR REPLACE FUNCTION awcms_guard_processing_restriction_step()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  decision text[] := ARRAY['status', 'decided_by', 'decided_at', 'decision_reason',
                           'continues', 'refusal_ground', 'close_cause'];
  lift text[] := ARRAY['status', 'lifted_by', 'lifted_at', 'lift_cause', 'lift_reason'];
  told text[] := ARRAY['informed_by', 'informed_at'];
  allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.informed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a processing restriction starts as a request'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF OLD.status = 'requested' AND NEW.status IN ('applied', 'refused', 'closed') THEN
    allowed := decision;
  ELSIF OLD.status = 'applied' AND NEW.status = 'lifted' THEN
    allowed := lift;
  ELSIF OLD.status = NEW.status AND OLD.status <> 'requested' AND OLD.informed_at IS NULL THEN
    allowed := told;
  END IF;

  IF allowed IS NULL
     OR (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
    RAISE EXCEPTION 'this step of a processing restriction is not allowed'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_processing_restrictions_step_guard
  BEFORE INSERT OR UPDATE ON awcms_processing_restrictions
  FOR EACH ROW EXECUTE FUNCTION awcms_guard_processing_restriction_step();

-- A merge would leave the restriction on a profile that nobody uses any more.
CREATE OR REPLACE FUNCTION awcms_guard_restricted_profile_merge()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.merged_into_profile_id IS NOT NULL
     AND NEW.merged_into_profile_id IS DISTINCT FROM OLD.merged_into_profile_id
     AND EXISTS (
       SELECT 1 FROM awcms_processing_restrictions r
        WHERE r.tenant_id = NEW.tenant_id AND r.profile_id = NEW.id
          AND r.status IN ('requested', 'applied')
     ) THEN
    RAISE EXCEPTION 'a profile with an open processing restriction cannot be merged'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_profiles_restriction_merge_guard
  BEFORE UPDATE OF merged_into_profile_id ON awcms_profiles
  FOR EACH ROW EXECUTE FUNCTION awcms_guard_restricted_profile_merge();

-- The application records a request and takes the steps. It deletes nothing and
-- cannot rewrite what was asked, by whom and when.
REVOKE ALL ON awcms_processing_restrictions FROM awcms_app, awcms_worker;
GRANT SELECT, INSERT ON awcms_processing_restrictions TO awcms_app;
GRANT UPDATE (status, decided_by, decided_at, decision_reason, continues,
              refusal_ground, close_cause, informed_by, informed_at,
              lifted_by, lifted_at, lift_cause, lift_reason)
  ON awcms_processing_restrictions TO awcms_app;

-- The purge by age asks whether a person is restricted, and reads no reason.
GRANT SELECT (tenant_id, profile_id, status)
  ON awcms_processing_restrictions TO awcms_worker;
-- sql/306 gave the worker the id, the tenant and the time of a location verdict.
-- The purge now also has to know whose verdict it is. Still not the verdict.
GRANT SELECT (employment_id)
  ON awcms_hr_attendance_location_evidence TO awcms_worker;

COMMENT ON TABLE awcms_processing_restrictions IS
  'Issue #2403, ADR-0203. CONFIDENTIAL. One row per request to restrict the processing of the data of one person (a profile). Steps: requested, then applied, refused or closed; applied, then lifted. Never deleted.';
