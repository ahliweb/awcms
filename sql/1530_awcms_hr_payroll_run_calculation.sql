-- `hr_payroll`: what the calculation of a regular run was told and what holds it
-- (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; owner decisions of 1 January
-- 2027). No rate, ceiling, category or regulation is shipped here.
--
-- ## What the database enforces
--
--   * Every calculation of a regular run leaves one record: the settings, the period and
--     the rule versions it used. Records are numbered per run, never changed and never
--     deleted, at most 50 per run.
--   * What could not be calculated is a finding of that record: a code, and the employment
--     or the rule set it is about. No amount, no name and no free text.
--   * A regular run is approved or finalized only when its newest record is of its current
--     calculation revision.
--   * The findings of the newest record are open. A run with an open finding is not
--     approved. Calculating again is the only way to close one.
--
-- ## Not enforced here
--
-- That the inputs of a calculation are unchanged at approval and finalization: the
-- application compares their digest.
--
-- That the lines are what the rules yield. The application computes them; SQL as
-- `awcms_app` could write other lines, or an empty record, as it can name any actor.

-- 1. The record of a calculation -----------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_run_calculations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  run_id uuid NOT NULL,
  -- Counts up per run. Written by the trigger.
  attempt integer NOT NULL,
  -- The revision of the run after this calculation. Unchanged when no line was written.
  calculation_revision bigint NOT NULL,
  -- All three are empty when the tenant never stated them.
  base_pay_counts_in_gross boolean,
  base_pay_counts_in_taxable boolean,
  proration_rounding_unit numeric(20, 4),
  period_starts_on date NOT NULL,
  period_ends_on date NOT NULL,
  pay_date date NOT NULL,
  -- Per rule that was applied: set, version, element, bases and selection date.
  rules jsonb NOT NULL,
  -- SHA-256 of the people, dates, terms, compensation versions and settings read. A later
  -- step of the run is refused by the application when they give another digest.
  inputs_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  CONSTRAINT awcms_hr_payroll_run_calculations_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_calculations_attempt_key
    UNIQUE (tenant_id, run_id, attempt),
  CONSTRAINT awcms_hr_payroll_run_calculations_settings_check
    CHECK (num_nonnulls(base_pay_counts_in_gross, base_pay_counts_in_taxable,
                        proration_rounding_unit) IN (0, 3)),
  CONSTRAINT awcms_hr_payroll_run_calculations_rules_check
    CHECK (jsonb_typeof(rules) = 'array'),
  CONSTRAINT awcms_hr_payroll_run_calculations_digest_check
    CHECK (inputs_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT awcms_hr_payroll_run_calculations_numbers_check
    CHECK (attempt > 0 AND calculation_revision >= 0),
  CONSTRAINT awcms_hr_payroll_run_calculations_run_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_calculations_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_calculations_created_by_idx
  ON awcms_hr_payroll_run_calculations (tenant_id, created_by);

-- 2. Findings ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_run_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  calculation_id uuid NOT NULL,
  -- Empty for a finding that holds the whole run.
  employment_id uuid,
  rule_set_id uuid,
  code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_hr_payroll_run_findings_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_findings_code_check
    CHECK (code ~ '^[a-z][a-z0-9_]{0,59}$'),
  CONSTRAINT awcms_hr_payroll_run_findings_calculation_fkey
    FOREIGN KEY (tenant_id, calculation_id)
    REFERENCES awcms_hr_payroll_run_calculations (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_findings_employment_fkey
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_findings_rule_set_fkey
    FOREIGN KEY (tenant_id, rule_set_id)
    REFERENCES awcms_hr_pay_rule_sets (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_findings_calculation_idx
  ON awcms_hr_payroll_run_findings (tenant_id, calculation_id, id);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_findings_employment_idx
  ON awcms_hr_payroll_run_findings (tenant_id, employment_id)
  WHERE employment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_findings_rule_set_idx
  ON awcms_hr_payroll_run_findings (tenant_id, rule_set_id)
  WHERE rule_set_id IS NOT NULL;

-- 3. Guards --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_calculations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_run awcms_hr_payroll_runs%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_calculations: the record of a calculation is append-only (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll: payroll writes require READ COMMITTED isolation (Issue #960)'
      USING ERRCODE = '25000';
  END IF;

  NEW.created_by := awcms_hr_payroll_actor(NEW.tenant_id);

  SELECT * INTO v_run
    FROM awcms_hr_payroll_runs
   WHERE tenant_id = NEW.tenant_id AND id = NEW.run_id
   FOR UPDATE;

  IF NOT FOUND OR v_run.kind <> 'regular'
     OR v_run.status NOT IN ('draft', 'calculated')
     OR NEW.calculation_revision IS DISTINCT FROM v_run.calculation_revision THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_calculations: this is not the current calculation of an open regular run (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  NEW.attempt := 1 + COALESCE(
    (SELECT max(c.attempt) FROM awcms_hr_payroll_run_calculations c
      WHERE c.tenant_id = NEW.tenant_id AND c.run_id = NEW.run_id),
    0
  );

  IF NEW.attempt > 50 THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_calculations: a run is calculated at most 50 times (Issue #960)'
      USING ERRCODE = '54000';
  END IF;

  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_findings_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_findings: a finding is never changed or deleted; calculate the run again (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  -- Only of the newest calculation of a run that can still be calculated.
  IF NOT EXISTS (
    SELECT 1
      FROM awcms_hr_payroll_run_calculations c
      JOIN awcms_hr_payroll_runs r
        ON r.tenant_id = c.tenant_id AND r.id = c.run_id
     WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.calculation_id
       AND r.status IN ('draft', 'calculated')
       AND NOT EXISTS (
         SELECT 1 FROM awcms_hr_payroll_run_calculations later
          WHERE later.tenant_id = c.tenant_id AND later.run_id = c.run_id
            AND later.attempt > c.attempt)
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_findings: a finding belongs to the newest calculation of an open run (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

-- A regular run is approved or finalized only with the record of its current calculation,
-- and no run is approved with an open finding. The name sorts after the other guards of the
-- runs, so that their refusals are answered first.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_record_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_record awcms_hr_payroll_run_calculations%ROWTYPE;
BEGIN
  IF NEW.status NOT IN ('approved', 'finalized') OR NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_record
    FROM awcms_hr_payroll_run_calculations
   WHERE tenant_id = NEW.tenant_id AND run_id = OLD.id
   ORDER BY attempt DESC
   LIMIT 1;

  IF OLD.kind = 'regular'
     AND v_record.calculation_revision IS DISTINCT FROM OLD.calculation_revision THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the run has no record of its current calculation (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'approved' AND EXISTS (
    SELECT 1 FROM awcms_hr_payroll_run_findings f
     WHERE f.tenant_id = NEW.tenant_id AND f.calculation_id = v_record.id
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the run has open findings (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_run_calculations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_run_calculations
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_run_calculations_guard();
CREATE TRIGGER awcms_hr_payroll_run_calculations_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_run_calculations
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();
CREATE TRIGGER awcms_hr_payroll_run_findings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_run_findings
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_run_findings_guard();
CREATE TRIGGER awcms_hr_payroll_run_findings_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_run_findings
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();
CREATE TRIGGER awcms_hr_payroll_runs_record_guard
  BEFORE UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_record_guard();

-- 4. Row-level security and privileges -----------------------------------------
ALTER TABLE awcms_hr_payroll_run_calculations ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_run_calculations FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_run_calculations_tenant_isolation
  ON awcms_hr_payroll_run_calculations
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_run_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_run_findings FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_run_findings_tenant_isolation
  ON awcms_hr_payroll_run_findings
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_run_calculations FROM awcms_app;
REVOKE UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_run_findings FROM awcms_app;
REVOKE ALL ON awcms_hr_payroll_run_calculations FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_run_findings FROM awcms_worker;
GRANT SELECT, INSERT ON awcms_hr_payroll_run_calculations TO awcms_app;
GRANT SELECT, INSERT ON awcms_hr_payroll_run_findings TO awcms_app;

-- A calculation that is repeated takes the lines of the one before out: it sets
-- `removed_at`. The guard of the lines (`sql/1153`, `sql/1154`) refuses every other change,
-- and every change once the run is approved, as on the other payroll tables.
GRANT UPDATE ON awcms_hr_payroll_run_lines TO awcms_app;

COMMENT ON TABLE awcms_hr_payroll_run_calculations IS
  'payroll-boundary: Issue #960 / ADR-0132 — internal. What one calculation of a regular run was told: settings, period and rule versions, and who ran it. Append-only. No person who is paid and no amount of pay.';
COMMENT ON TABLE awcms_hr_payroll_run_findings IS
  'payroll-boundary: Issue #960 / ADR-0132 — CONFIDENTIAL (why a person is not paid by a run). A code and an employment or a rule set. Append-only. No amount and no free text.';
