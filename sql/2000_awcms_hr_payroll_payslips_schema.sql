-- Payslips and their correction notes (Issue #961, epic item 28; ADR-0132).
--
-- ## What a payslip is
--
-- One row for each employment a regular or off-cycle run pays, written when the
-- run is finalized. The database computes every figure from the live lines of the
-- run: a caller names the run and the employment, and nothing else. A run that is
-- finalized is frozen (sql/1153), so the lines a payslip is read with are the
-- lines its totals were computed from. A reversal pays nobody and derives none.
--
-- ## When the employee sees it
--
-- `released_at` is the moment the payment of the run was recorded: recording the
-- payment releases the payslips of the run, and no separate release step exists.
-- Only `released_at` and `acknowledged_at` ever change, each of them once. A
-- payslip is never deleted.
--
-- A run that was finalized before this migration gets its payslips when its
-- payment is recorded. A run that was already paid gets none: nothing here
-- backfills, because the payout account of that time cannot be reconstructed.
--
-- ## Correction notes
--
-- A payslip is never rewritten. A correction is a note appended to it, by a
-- person who is not the one it pays, and only once the employee can see it.
--
-- ## Triggers on the run
--
-- A third AFTER trigger on the runs, so the reviewed run guards stay as they are.
-- It fires after `awcms_hr_payroll_runs_log` and before
-- `awcms_hr_payroll_runs_reverse` (AFTER triggers fire in name order).
--
-- The runtime role runs the trigger with its own rights, so it holds SELECT,
-- INSERT and UPDATE on the payslips; the guard refuses everything but the two
-- stamps. awcms_worker holds nothing.

CREATE TABLE IF NOT EXISTS awcms_hr_payslips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  run_id uuid NOT NULL,
  employment_id uuid NOT NULL,
  -- The approved account at the moment the payslip was derived; NULL when the
  -- employment had none. Never the account number.
  payout_account_id uuid,
  currency_code text NOT NULL,
  gross_total numeric(24,4) NOT NULL,
  deduction_total numeric(24,4) NOT NULL,
  withholding_total numeric(24,4) NOT NULL,
  employer_total numeric(24,4) NOT NULL,
  recovery_total numeric(24,4) NOT NULL,
  net_total numeric(24,4) NOT NULL,
  derived_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  acknowledged_at timestamptz,
  CONSTRAINT awcms_hr_payslips_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payslips_employment_key
    UNIQUE (tenant_id, run_id, employment_id),
  CONSTRAINT awcms_hr_payslips_run_fk
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  CONSTRAINT awcms_hr_payslips_employment_fk
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_payslips_payout_account_fk
    FOREIGN KEY (tenant_id, payout_account_id)
    REFERENCES awcms_hr_payout_accounts (tenant_id, id),
  CONSTRAINT awcms_hr_payslips_totals_check CHECK (
    net_total = gross_total - deduction_total - withholding_total + recovery_total
    AND recovery_total <= 0
  ),
  CONSTRAINT awcms_hr_payslips_acknowledged_check CHECK (
    acknowledged_at IS NULL OR released_at IS NOT NULL
  )
);

-- The list of a run, by keyset.
CREATE INDEX IF NOT EXISTS awcms_hr_payslips_run_idx
  ON awcms_hr_payslips (tenant_id, run_id, derived_at, id);
-- The foreign key to the employment, and the list of one employee.
CREATE INDEX IF NOT EXISTS awcms_hr_payslips_employment_idx
  ON awcms_hr_payslips (tenant_id, employment_id, released_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payslips_payout_account_idx
  ON awcms_hr_payslips (tenant_id, payout_account_id)
  WHERE payout_account_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS awcms_hr_payslip_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  payslip_id uuid NOT NULL,
  -- Taken from the payslip by the database: the path from a note to the person.
  employment_id uuid NOT NULL,
  -- Named for what they are: a table of id, tenant, employment, note, created_at
  -- and created_by would look like half the schema to the payroll lookalike
  -- check (Issue #1077), which would then report ordinary tables as copies of it.
  correction_note text NOT NULL,
  noted_at timestamptz NOT NULL DEFAULT now(),
  noted_by uuid NOT NULL,
  CONSTRAINT awcms_hr_payslip_notes_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payslip_notes_payslip_fk
    FOREIGN KEY (tenant_id, payslip_id)
    REFERENCES awcms_hr_payslips (tenant_id, id),
  CONSTRAINT awcms_hr_payslip_notes_employment_fk
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_payslip_notes_noted_by_fk
    FOREIGN KEY (tenant_id, noted_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payslip_notes_note_check CHECK (
    char_length(btrim(correction_note)) >= 3
    AND char_length(correction_note) <= 500
    AND correction_note !~ '[[:cntrl:]]'
  )
);

CREATE INDEX IF NOT EXISTS awcms_hr_payslip_notes_payslip_idx
  ON awcms_hr_payslip_notes (tenant_id, payslip_id, noted_at, id);
CREATE INDEX IF NOT EXISTS awcms_hr_payslip_notes_employment_idx
  ON awcms_hr_payslip_notes (tenant_id, employment_id);
CREATE INDEX IF NOT EXISTS awcms_hr_payslip_notes_noted_by_idx
  ON awcms_hr_payslip_notes (tenant_id, noted_by);

CREATE OR REPLACE FUNCTION awcms_hr_payroll_payslips_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_kind text;
  v_status text;
  v_currency text;
  v_paid_at timestamptz;
  v_lines integer;
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payslips: a payslip is never deleted (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  SELECT r.kind, r.status, r.currency_code, r.paid_at
    INTO v_kind, v_status, v_currency, v_paid_at
    FROM awcms_hr_payroll_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;

  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.payout_account_id, NEW.currency_code, NEW.gross_total,
                    NEW.deduction_total, NEW.withholding_total,
                    NEW.employer_total, NEW.recovery_total, NEW.net_total,
                    NEW.released_at, NEW.acknowledged_at) <> 0 THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: the figures and stamps of a payslip are written by the database only (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    IF v_kind IS NULL OR v_kind = 'reversal'
       OR v_status NOT IN ('finalized', 'paid') THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: a payslip comes from a finalized or paid run that is not a reversal (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    SELECT count(*),
           COALESCE(sum(l.amount) FILTER (WHERE l.element_kind = 'earning'), 0),
           COALESCE(sum(l.amount) FILTER (WHERE l.element_kind = 'deduction'), 0),
           COALESCE(sum(l.amount) FILTER (WHERE l.element_kind = 'withholding'), 0),
           COALESCE(sum(l.amount)
                    FILTER (WHERE l.element_kind = 'employer_contribution'), 0),
           COALESCE(sum(l.amount) FILTER (WHERE l.element_kind = 'recovery'), 0)
      INTO v_lines, NEW.gross_total, NEW.deduction_total,
           NEW.withholding_total, NEW.employer_total, NEW.recovery_total
      FROM awcms_hr_payroll_run_lines l
     WHERE l.tenant_id = NEW.tenant_id AND l.employment_id = NEW.employment_id
       AND l.run_id = NEW.run_id AND l.removed_at IS NULL;

    IF v_lines = 0 THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: the run pays no line to this employment (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    NEW.net_total := NEW.gross_total - NEW.deduction_total
                     - NEW.withholding_total + NEW.recovery_total;
    NEW.currency_code := v_currency;
    NEW.derived_at := clock_timestamp();

    SELECT a.id INTO NEW.payout_account_id
      FROM awcms_hr_payout_accounts a
     WHERE a.tenant_id = NEW.tenant_id AND a.employment_id = NEW.employment_id
       AND a.status = 'approved';

    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - ARRAY['released_at', 'acknowledged_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['released_at', 'acknowledged_at']) THEN
    RAISE EXCEPTION
      'awcms_hr_payslips: a payslip is immutable; only its release and acknowledgement are stamped (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.released_at IS DISTINCT FROM OLD.released_at THEN
    IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL
       OR v_status IS DISTINCT FROM 'paid' OR v_paid_at IS NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: a payslip is released once, by recording the payment of its run (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    NEW.released_at := v_paid_at;
  END IF;

  IF NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at THEN
    IF OLD.acknowledged_at IS NOT NULL OR NEW.acknowledged_at IS NULL
       OR OLD.released_at IS NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: a released payslip is acknowledged once (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

    IF NOT EXISTS (
      SELECT 1 FROM awcms_hr_employments e
       WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.employment_id
         AND e.tenant_user_id = v_actor AND e.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payslips: only the employee it pays acknowledges a payslip (Issue #961)'
        USING ERRCODE = '55000';
    END IF;

    NEW.acknowledged_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_payslip_notes_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_employment uuid;
  v_released timestamptz;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payslip_notes: a note is appended and never changed or removed (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.employment_id IS NOT NULL OR NEW.noted_by IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payslip_notes: the employment and the author are written by the database only (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  NEW.noted_by := awcms_hr_payroll_actor(NEW.tenant_id);
  NEW.noted_at := clock_timestamp();

  -- The row lock serialises the writers of one payslip, so the cap below holds.
  SELECT p.employment_id, p.released_at INTO v_employment, v_released
    FROM awcms_hr_payslips p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.payslip_id
     FOR UPDATE;

  IF v_employment IS NULL OR v_released IS NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payslip_notes: a note is added to a released payslip (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  IF awcms_hr_payroll_is_payee(NEW.tenant_id, NEW.noted_by, v_employment) THEN
    RAISE EXCEPTION
      'awcms_hr_payslip_notes: nobody annotates their own payslip (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  IF (SELECT count(*) FROM awcms_hr_payslip_notes n
       WHERE n.tenant_id = NEW.tenant_id AND n.payslip_id = NEW.payslip_id) >= 20 THEN
    RAISE EXCEPTION
      'awcms_hr_payslip_notes: a payslip holds at most 20 notes (Issue #961)'
      USING ERRCODE = '55000';
  END IF;

  NEW.employment_id := v_employment;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_payslips()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF NEW.kind <> 'reversal' AND NEW.status IN ('finalized', 'paid')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    -- One statement, bounded by the employments of one run.
    INSERT INTO awcms_hr_payslips (tenant_id, run_id, employment_id)
    SELECT DISTINCT l.tenant_id, l.run_id, l.employment_id
      FROM awcms_hr_payroll_run_lines l
     WHERE l.tenant_id = NEW.tenant_id AND l.run_id = NEW.id
       AND l.removed_at IS NULL
    ON CONFLICT (tenant_id, run_id, employment_id) DO NOTHING;

    IF NEW.status = 'paid' THEN
      UPDATE awcms_hr_payslips SET released_at = NEW.paid_at
       WHERE tenant_id = NEW.tenant_id AND run_id = NEW.id
         AND released_at IS NULL;
    END IF;
  END IF;

  RETURN NULL;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_payslips_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payslips
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_payslips_guard();
CREATE TRIGGER awcms_hr_payroll_payslips_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payslips
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();
CREATE TRIGGER awcms_hr_payroll_payslip_notes_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payslip_notes
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_payslip_notes_guard();
CREATE TRIGGER awcms_hr_payroll_payslip_notes_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payslip_notes
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();
CREATE TRIGGER awcms_hr_payroll_runs_payslips
  AFTER UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_payslips();

ALTER TABLE awcms_hr_payslips ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payslips FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payslips_tenant_isolation ON awcms_hr_payslips
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payslip_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payslip_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payslip_notes_tenant_isolation ON awcms_hr_payslip_notes
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_hr_payslips FROM awcms_app;
REVOKE UPDATE, DELETE, TRUNCATE ON awcms_hr_payslip_notes FROM awcms_app;
REVOKE ALL ON awcms_hr_payslips FROM awcms_worker;
REVOKE ALL ON awcms_hr_payslip_notes FROM awcms_worker;

COMMENT ON TABLE awcms_hr_payslips IS
  'payroll-boundary: Issue #961 / ADR-0132 — RESTRICTED (the pay of one person). Derived by the database from the lines of a finalized run; immutable except its release and acknowledgement.';
COMMENT ON TABLE awcms_hr_payslip_notes IS
  'payroll-boundary: Issue #961 / ADR-0132 — CONFIDENTIAL (a correction note on the pay of one person). Append-only.';
