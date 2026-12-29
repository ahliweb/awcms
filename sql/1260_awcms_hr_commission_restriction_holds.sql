-- Issue #2462, ADR-0203 sections 2, 5 and 7. Commission asks whether the
-- processing of a person is restricted before an accrual is posted, approved,
-- released or paid. A step that has to wait is one row here, and an approver
-- decides it: let this step go on, or leave it.
--
-- One row per step, item and restriction: a decision counts for that step only
-- and only under the restriction it was made for. It never changes the
-- restriction. A row is never deleted.
--
-- The row holds ids, codes and the reason of the approver. It holds no amount.
--
-- Additive: one table with a guard on its steps, and one column on the intake
-- queue that marks a request which waits. The update guard of that queue
-- (sql/321) allowed only a void to be deferred; an accrual that waits for a
-- restricted person is deferred the same way.

CREATE TABLE IF NOT EXISTS awcms_hr_commission_restriction_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  -- The request in awcms_processing_restrictions that was in force. No foreign
  -- key: the table belongs to data_lifecycle and is asked through its port.
  restriction_id uuid NOT NULL,
  step text NOT NULL,
  employment_id uuid NOT NULL,
  -- The source identity of the commission, the same for all four steps.
  source_type text NOT NULL,
  source_ref text NOT NULL,
  source_line text NOT NULL DEFAULT '',
  -- NULL for the step "post": there is no accrual yet. No foreign key: this
  -- table holds no pay data and is a reasoned exception to the payroll table
  -- family (PAYROLL_OWNED_NON_PAYROLL_TABLES), so it may not depend on a
  -- payroll table (Issue #1077).
  accrual_id uuid,
  -- Who asked for the step. For a queued request: the intake system actor.
  requested_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decision text,
  legal_ground text,
  reason text,
  decided_by uuid,
  decided_at timestamptz,
  -- Set when the step was taken, or when there is nothing left to take.
  closed_at timestamptz,
  CONSTRAINT awcms_hr_commission_restriction_holds_subject_key
    UNIQUE (tenant_id, step, employment_id, source_type, source_ref,
            source_line, restriction_id),
  CONSTRAINT awcms_hr_commission_restriction_holds_employment_fkey
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_commission_restriction_holds_requested_by_fkey
    FOREIGN KEY (tenant_id, requested_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_commission_restriction_holds_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_commission_restriction_holds_step_check
    CHECK (step IN ('post', 'approve', 'release', 'pay')),
  CONSTRAINT awcms_hr_commission_restriction_holds_source_check
    CHECK (
      source_type ~ '^[a-z][a-z0-9_.-]{0,62}$'
      AND source_ref ~ '^[A-Za-z0-9_.:-]{1,200}$'
      AND source_line ~ '^[A-Za-z0-9_.:-]{0,64}$'
    ),
  -- UU PDP Pasal 41(2): the same three grounds as a refusal of a restriction.
  CONSTRAINT awcms_hr_commission_restriction_holds_decision_check
    CHECK (
      (decision IS NULL AND legal_ground IS NULL AND reason IS NULL
        AND decided_by IS NULL AND decided_at IS NULL)
      OR
      (decision IS NOT NULL AND legal_ground IS NOT NULL AND reason IS NOT NULL
        AND decided_by IS NOT NULL AND decided_at IS NOT NULL
        AND decision IN ('proceed', 'leave')
        AND legal_ground IN
          ('law_forbids', 'safety_of_others', 'written_agreement')
        AND char_length(reason) BETWEEN 8 AND 2000)
    )
);

-- The list of steps that still wait, newest first.
CREATE INDEX IF NOT EXISTS awcms_hr_commission_restriction_holds_open_idx
  ON awcms_hr_commission_restriction_holds (tenant_id, created_at DESC, id DESC)
  WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_commission_restriction_holds_employment_idx
  ON awcms_hr_commission_restriction_holds (tenant_id, employment_id);
CREATE INDEX IF NOT EXISTS awcms_hr_commission_restriction_holds_requested_by_idx
  ON awcms_hr_commission_restriction_holds (tenant_id, requested_by)
  WHERE requested_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_commission_restriction_holds_decided_by_idx
  ON awcms_hr_commission_restriction_holds (tenant_id, decided_by)
  WHERE decided_by IS NOT NULL;

ALTER TABLE awcms_hr_commission_restriction_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_commission_restriction_holds FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_hr_commission_restriction_holds_tenant_isolation
  ON awcms_hr_commission_restriction_holds
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- A row is born undecided and open. It is decided once, and closed once. What it
-- is about never changes. Nobody decides a step of their own commission.
CREATE OR REPLACE FUNCTION awcms_hr_commission_restriction_holds_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_commission_restriction_hold$
DECLARE
  decision_columns text[] := ARRAY['decision', 'legal_ground', 'reason',
                                   'decided_by', 'decided_at', 'closed_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.decision IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a waiting commission step starts undecided and open'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - decision_columns) IS DISTINCT FROM
       (to_jsonb(OLD) - decision_columns)
     OR (OLD.closed_at IS NOT NULL)
     OR (OLD.decision IS NOT NULL AND (
          NEW.decision IS DISTINCT FROM OLD.decision
          OR NEW.legal_ground IS DISTINCT FROM OLD.legal_ground
          OR NEW.reason IS DISTINCT FROM OLD.reason
          OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
          OR NEW.decided_at IS DISTINCT FROM OLD.decided_at)) THEN
    RAISE EXCEPTION 'this change of a waiting commission step is not allowed'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.decision IS NULL AND NEW.decision IS NOT NULL AND EXISTS (
       SELECT 1
         FROM awcms_hr_employments e
        WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.employment_id
          AND (e.tenant_user_id = NEW.decided_by
               OR e.profile_id = (
                    SELECT i.profile_id
                      FROM awcms_tenant_users tu
                      JOIN awcms_identities i
                        ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
                     WHERE tu.tenant_id = NEW.tenant_id
                       AND tu.id = NEW.decided_by))
     ) THEN
    RAISE EXCEPTION 'nobody decides a step of their own commission'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$awcms_hr_commission_restriction_hold$;

CREATE TRIGGER awcms_hr_commission_restriction_holds_guard
  BEFORE INSERT OR UPDATE ON awcms_hr_commission_restriction_holds
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_commission_restriction_holds_guard();

-- The request role records, decides and closes. It deletes nothing, and the
-- worker holds nothing here.
REVOKE ALL ON awcms_hr_commission_restriction_holds FROM awcms_app, awcms_worker;
GRANT SELECT, INSERT, UPDATE ON awcms_hr_commission_restriction_holds TO awcms_app;

COMMENT ON TABLE awcms_hr_commission_restriction_holds IS
  'Issue #2462, ADR-0203. CONFIDENTIAL. One row per commission step that waits for a person whose processing is restricted, with the decision of an approver (who, when, which step, reason, legal ground). No amount. Never deleted.';

-- A queued request that waits stays `pending` and says why. It is work, so the
-- retention purge of the queue never removes it.
ALTER TABLE awcms_hr_commission_intents
  ADD COLUMN IF NOT EXISTS waiting_reason text;

ALTER TABLE awcms_hr_commission_intents
  ADD CONSTRAINT awcms_hr_commission_intents_waiting_reason_check
    CHECK (
      waiting_reason IS NULL
      OR (waiting_reason = 'processing_restricted'
          AND status IN ('pending', 'posting'))
    );

-- A request is born not waiting: only the poster's deferral marks it. A second
-- insert guard, so the SECURITY DEFINER guard of sql/321 and its owner stay as
-- they are.
CREATE OR REPLACE FUNCTION awcms_hr_commission_intents_guard_waiting_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.waiting_reason IS NOT NULL THEN
    RAISE EXCEPTION 'awcms_hr_commission: an intake row is born not waiting'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_hr_commission_intents_guard_waiting_insert
  BEFORE INSERT ON awcms_hr_commission_intents
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_commission_intents_guard_waiting_insert();

-- The update guard of sql/321, with one change: a deferral is no longer for a
-- void only.
CREATE OR REPLACE FUNCTION awcms_hr_commission_intents_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.source_type IS DISTINCT FROM OLD.source_type
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.source_line IS DISTINCT FROM OLD.source_line
     OR NEW.employment_id IS DISTINCT FROM OLD.employment_id
     OR NEW.rule_key IS DISTINCT FROM OLD.rule_key
     OR NEW.base_amount IS DISTINCT FROM OLD.base_amount
     OR NEW.units IS DISTINCT FROM OLD.units
     OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.occurred_on IS DISTINCT FROM OLD.occurred_on
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.claimed_by_tenant_user_id IS DISTINCT FROM OLD.claimed_by_tenant_user_id
     OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
     OR NEW.request_digest IS DISTINCT FROM OLD.request_digest
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'awcms_hr_commission: the request of an intake row is immutable (%)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('posted', 'refused', 'failed') THEN
    RAISE EXCEPTION
      'awcms_hr_commission: intake row % is %, and a settled row does not change',
      OLD.id, OLD.status
      USING ERRCODE = '55000';
  END IF;

  IF NOT (
       (OLD.status = 'pending' AND NEW.status IN ('pending', 'posting'))
    OR (OLD.status = 'posting'
        AND NEW.status IN ('posting', 'pending', 'posted', 'refused', 'failed'))
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_commission: intake row % may not move from % to %',
      OLD.id, OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;

  IF NEW.deferrals < OLD.deferrals THEN
    RAISE EXCEPTION
      'awcms_hr_commission: deferrals of intake row % never go down', OLD.id
      USING ERRCODE = '55000';
  END IF;

  -- A deferral (posting -> pending) gives back the claim's 1 attempt and counts
  -- in deferrals, which stops at its CHECK: a restriction has no end date. A
  -- void waits for its accrual, an accrual for a restricted person (Issue #2462).
  -- Nothing else lowers attempts or raises deferrals.
  IF (NEW.attempts < OLD.attempts OR NEW.deferrals > OLD.deferrals)
     AND NOT (
       OLD.status = 'posting'
       AND NEW.status = 'pending'
       AND NEW.attempts = OLD.attempts - 1
       AND NEW.deferrals = LEAST(OLD.deferrals + 1, 100000)
     ) THEN
    RAISE EXCEPTION
      'awcms_hr_commission: intake row % changes its counters only on a deferral',
      OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.updated_at := now();

  RETURN NEW;
END;
$function$;
