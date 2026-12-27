-- `hr_payroll` phase 3, second slice: deduction types, runs, their lines and their
-- event log (Issue #957, ADR-0132, ADR-0136; `docs/awcms/hr-payroll.md` sections
-- 7.2, 7.4, 7.5 and 9). No calculation of pay: something else writes the lines
-- (Issue #958). The reversal of a run is the next migration.
--
-- ## What the database enforces, so a bug or a maintenance session cannot
--
--   * WHO MAY DO WHAT TO A RUN (ADR-0136). In both modes the approver neither
--     calculated the run, nor wrote or removed a line of it, nor pays it. In strict mode the
--     person who finalizes or pays did neither of the first two, and the payer did
--     not finalize it. The trigger compares PERSONS (`awcms_hr_payroll_same_person`),
--     the CHECK constraints compare logins and stay when a trigger is switched off.
--     The mode is read at every calculation, kept on the run and never sent by a
--     caller.
--   * NOBODY MOVES A RUN THAT PAYS THEM (PS-01), in either mode: calculate, approve,
--     finalize, pay, and also write or remove their own line. Cancelling is allowed.
--   * AN APPROVAL COUNTS FOR THE FIGURES THAT WERE READ (PS-03). A calculation raises
--     `calculation_revision` and stores totals and a digest that the database computes
--     from the lines. Approving and finalizing name the revision; approving,
--     finalizing and paying compute the figures again and refuse any difference.
--   * FROZEN FROM THE APPROVAL. A line is added or removed only while the run is
--     draft or calculated, and is never edited. A removed line stays in the table with
--     who removed it, and counts nowhere. The line guard locks the run row, so a line
--     and an approval cannot pass each other.
--   * A DEDUCTION HAS A LEGAL GROUND. It names a published deduction type, whose text
--     the tenant wrote and a second person published. No ground is shipped.
--   * EVERY STEP IS LOGGED by a trigger, without an amount. The log is append-only, and
--     an event that does not repeat the run it belongs to is refused.
--
-- ## One rule that is easy to miss
--
-- An UPDATE that leaves a calculated run `calculated` IS a calculation: it raises the
-- revision and an approval for the older one is refused. There is no silent update.
--
-- ## Locks
--
-- One order everywhere: the run row, then the tenant lock of sql/1151. The line guard
-- takes the run row only. The writers of a number (`run_no`, `version`) and the
-- calculation take the tenant lock exclusively; the other steps share it, so a type
-- cannot be withdrawn, and a period cannot be locked, in the middle of one.
--
-- ## Classification
--
-- `awcms_hr_payroll_run_lines` is CONFIDENTIAL: a person's pay. Runs are restricted:
-- the total of a run with one employee is that person's pay. No name, identifier,
-- account or free text; reasons, codes and references are patterns. All four tables
-- carry the `payroll-boundary` marker. `awcms_worker` gets nothing.

-- 1. Deduction types -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_deduction_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  code text NOT NULL,
  -- Counts up per code. Written by the trigger.
  version integer NOT NULL,
  -- The provision or agreement the tenant relies on, in its own words.
  legal_ground text NOT NULL,
  -- `type`: one document covers every use. `line`: each line names its own.
  evidence_scope text NOT NULL,
  -- An opaque reference to a document kept elsewhere, never the document.
  evidence_ref text,
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  published_at timestamptz,
  published_by uuid,
  retired_at timestamptz,
  retired_by uuid,
  CONSTRAINT awcms_hr_payroll_deduction_types_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_deduction_types_version_key
    UNIQUE (tenant_id, code, version),
  CONSTRAINT awcms_hr_payroll_deduction_types_code_check
    CHECK (code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_payroll_deduction_types_legal_ground_check
    CHECK (char_length(legal_ground) BETWEEN 3 AND 300
           AND legal_ground = btrim(legal_ground)
           AND legal_ground !~ '[[:cntrl:]]'),
  CONSTRAINT awcms_hr_payroll_deduction_types_evidence_scope_check
    CHECK (evidence_scope IN ('type', 'line')),
  CONSTRAINT awcms_hr_payroll_deduction_types_evidence_check
    CHECK ((evidence_scope = 'type') = (evidence_ref IS NOT NULL)
           AND (evidence_ref IS NULL
                OR evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9:._/-]{0,119}$')),
  CONSTRAINT awcms_hr_payroll_deduction_types_status_check
    CHECK (status IN ('draft', 'published', 'retired')),
  CONSTRAINT awcms_hr_payroll_deduction_types_publisher_not_author_check
    CHECK (published_by IS NULL OR published_by <> created_by),
  CONSTRAINT awcms_hr_payroll_deduction_types_lifecycle_check
    CHECK (
      num_nonnulls(published_at, published_by) IN (0, 2)
      AND (status <> 'draft' OR published_at IS NULL)
      AND (status <> 'published' OR published_at IS NOT NULL)
      AND num_nonnulls(retired_at, retired_by)
        = CASE WHEN status = 'retired' THEN 2 ELSE 0 END
    ),
  CONSTRAINT awcms_hr_payroll_deduction_types_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_deduction_types_published_by_fkey
    FOREIGN KEY (tenant_id, published_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_deduction_types_retired_by_fkey
    FOREIGN KEY (tenant_id, retired_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

-- One version of a code is in force. A second publication is refused, not merged.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_deduction_types_published_key
  ON awcms_hr_payroll_deduction_types (tenant_id, code)
  WHERE status = 'published';
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_deduction_types_list_idx
  ON awcms_hr_payroll_deduction_types (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_deduction_types_created_by_idx
  ON awcms_hr_payroll_deduction_types (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_deduction_types_published_by_idx
  ON awcms_hr_payroll_deduction_types (tenant_id, published_by)
  WHERE published_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_deduction_types_retired_by_idx
  ON awcms_hr_payroll_deduction_types (tenant_id, retired_by)
  WHERE retired_by IS NOT NULL;

-- 2. Runs ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  period_id uuid NOT NULL,
  -- Counts up per period. Written by the trigger.
  run_no integer NOT NULL,
  kind text NOT NULL,
  currency_code text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  -- The mode in force when the run was calculated, empty before that.
  sod_mode text,
  calculation_revision bigint NOT NULL DEFAULT 0,
  -- SHA-256 of the lines. The totals follow from the same lines.
  totals_digest text,
  line_count integer,
  employee_count integer,
  gross_total numeric(24,4),
  deduction_total numeric(24,4),
  withholding_total numeric(24,4),
  employer_total numeric(24,4),
  net_total numeric(24,4),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  calculated_at timestamptz,
  calculated_by uuid,
  approved_at timestamptz,
  approved_by uuid,
  approved_revision bigint,
  finalized_at timestamptz,
  finalized_by uuid,
  finalized_revision bigint,
  paid_at timestamptz,
  paid_by uuid,
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancel_reason_code text,
  CONSTRAINT awcms_hr_payroll_runs_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_run_no_key UNIQUE (tenant_id, period_id, run_no),
  CONSTRAINT awcms_hr_payroll_runs_kind_check
    CHECK (kind IN ('regular', 'off_cycle')),
  CONSTRAINT awcms_hr_payroll_runs_currency_check
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  CONSTRAINT awcms_hr_payroll_runs_status_check
    CHECK (status IN ('draft', 'calculated', 'approved', 'finalized', 'paid',
                      'cancelled')),
  CONSTRAINT awcms_hr_payroll_runs_sod_mode_check
    CHECK (sod_mode IS NULL OR sod_mode IN ('strict', 'relaxed')),
  CONSTRAINT awcms_hr_payroll_runs_digest_check
    CHECK (totals_digest IS NULL OR totals_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT awcms_hr_payroll_runs_cancel_reason_check
    CHECK (cancel_reason_code IS NULL
           OR cancel_reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  -- A calculated run has every figure, a run that never was has none.
  CONSTRAINT awcms_hr_payroll_runs_figures_check
    CHECK (
      calculation_revision >= 0
      AND num_nonnulls(sod_mode, totals_digest, line_count, employee_count,
                       gross_total, deduction_total, withholding_total,
                       employer_total, net_total, calculated_at, calculated_by)
        = CASE WHEN calculation_revision = 0 THEN 0 ELSE 11 END
      AND net_total = gross_total - deduction_total - withholding_total
    ),
  CONSTRAINT awcms_hr_payroll_runs_lifecycle_check
    CHECK (
      (status <> 'draft' OR calculation_revision = 0)
      AND (status IN ('draft', 'cancelled') OR calculation_revision > 0)
      AND num_nonnulls(approved_at, approved_by, approved_revision) IN (0, 3)
      AND (status NOT IN ('draft', 'calculated') OR approved_at IS NULL)
      AND (status NOT IN ('approved', 'finalized', 'paid') OR approved_at IS NOT NULL)
      AND (approved_revision IS NULL OR approved_revision = calculation_revision)
      AND num_nonnulls(finalized_at, finalized_by, finalized_revision)
        = CASE WHEN status IN ('finalized', 'paid') THEN 3 ELSE 0 END
      AND (finalized_revision IS NULL OR finalized_revision = calculation_revision)
      AND num_nonnulls(paid_at, paid_by)
        = CASE WHEN status = 'paid' THEN 2 ELSE 0 END
      AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason_code)
        = CASE WHEN status = 'cancelled' THEN 3 ELSE 0 END
    ),
  -- The pairs of ADR-0136, by login. The first two hold in both modes.
  CONSTRAINT awcms_hr_payroll_runs_approver_not_calculator_check
    CHECK (approved_by IS NULL OR approved_by <> calculated_by),
  CONSTRAINT awcms_hr_payroll_runs_approver_not_payer_check
    CHECK (paid_by IS NULL OR paid_by <> approved_by),
  CONSTRAINT awcms_hr_payroll_runs_strict_finalizer_not_calculator_check
    CHECK (sod_mode = 'relaxed' OR finalized_by IS NULL
           OR finalized_by <> calculated_by),
  CONSTRAINT awcms_hr_payroll_runs_strict_payer_not_calculator_check
    CHECK (sod_mode = 'relaxed' OR paid_by IS NULL OR paid_by <> calculated_by),
  CONSTRAINT awcms_hr_payroll_runs_strict_payer_not_finalizer_check
    CHECK (sod_mode = 'relaxed' OR paid_by IS NULL OR paid_by <> finalized_by),
  CONSTRAINT awcms_hr_payroll_runs_period_fkey
    FOREIGN KEY (tenant_id, period_id)
    REFERENCES awcms_hr_payroll_periods (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_calculated_by_fkey
    FOREIGN KEY (tenant_id, calculated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_finalized_by_fkey
    FOREIGN KEY (tenant_id, finalized_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_paid_by_fkey
    FOREIGN KEY (tenant_id, paid_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_runs_cancelled_by_fkey
    FOREIGN KEY (tenant_id, cancelled_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_list_idx
  ON awcms_hr_payroll_runs (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_created_by_idx
  ON awcms_hr_payroll_runs (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_calculated_by_idx
  ON awcms_hr_payroll_runs (tenant_id, calculated_by) WHERE calculated_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_approved_by_idx
  ON awcms_hr_payroll_runs (tenant_id, approved_by) WHERE approved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_finalized_by_idx
  ON awcms_hr_payroll_runs (tenant_id, finalized_by) WHERE finalized_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_paid_by_idx
  ON awcms_hr_payroll_runs (tenant_id, paid_by) WHERE paid_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_cancelled_by_idx
  ON awcms_hr_payroll_runs (tenant_id, cancelled_by) WHERE cancelled_by IS NOT NULL;

-- 3. Lines ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_run_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  run_id uuid NOT NULL,
  employment_id uuid NOT NULL,
  -- The login of the employee when the line was written. A later change of the
  -- employment must not let that person approve their own pay.
  payee_tenant_user_id uuid,
  element_kind text NOT NULL,
  element_code text NOT NULL,
  -- Never negative: the kind says in which direction it counts.
  amount numeric(20,4) NOT NULL,
  -- How the amount came about, as a code.
  basis text NOT NULL,
  worked_minutes integer,
  units numeric(14,4),
  deduction_type_id uuid,
  evidence_ref text,
  -- The pay version the amount rests on, if it rests on one.
  compensation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  -- A removed line stays, counts nowhere, and says who took it out.
  removed_at timestamptz,
  removed_by uuid,
  CONSTRAINT awcms_hr_payroll_run_lines_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_element_kind_check
    CHECK (element_kind IN ('earning', 'deduction', 'withholding',
                            'employer_contribution')),
  CONSTRAINT awcms_hr_payroll_run_lines_codes_check
    CHECK (element_code ~ '^[a-z][a-z0-9_.-]{0,39}$'
           AND basis ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  -- NaN sorts above every number, so the upper bound refuses it.
  CONSTRAINT awcms_hr_payroll_run_lines_amount_check
    CHECK (amount >= 0 AND amount < 1000000000000),
  CONSTRAINT awcms_hr_payroll_run_lines_inputs_check
    CHECK ((worked_minutes IS NULL OR worked_minutes BETWEEN 0 AND 527040)
           AND (units IS NULL OR (units >= 0 AND units < 1000000000))),
  CONSTRAINT awcms_hr_payroll_run_lines_deduction_type_check
    CHECK ((element_kind = 'deduction') = (deduction_type_id IS NOT NULL)),
  CONSTRAINT awcms_hr_payroll_run_lines_evidence_check
    CHECK (evidence_ref IS NULL
           OR (element_kind = 'deduction'
               AND evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9:._/-]{0,119}$')),
  CONSTRAINT awcms_hr_payroll_run_lines_removal_check
    CHECK (num_nonnulls(removed_at, removed_by) IN (0, 2)),
  CONSTRAINT awcms_hr_payroll_run_lines_run_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_employment_fkey
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_payee_fkey
    FOREIGN KEY (tenant_id, payee_tenant_user_id)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_deduction_type_fkey
    FOREIGN KEY (tenant_id, deduction_type_id)
    REFERENCES awcms_hr_payroll_deduction_types (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_compensation_fkey
    FOREIGN KEY (tenant_id, compensation_id)
    REFERENCES awcms_hr_compensation (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_lines_removed_by_fkey
    FOREIGN KEY (tenant_id, removed_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_run_idx
  ON awcms_hr_payroll_run_lines (tenant_id, run_id, created_at, id);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_employment_idx
  ON awcms_hr_payroll_run_lines (tenant_id, employment_id);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_payee_idx
  ON awcms_hr_payroll_run_lines (tenant_id, payee_tenant_user_id)
  WHERE payee_tenant_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_deduction_type_idx
  ON awcms_hr_payroll_run_lines (tenant_id, deduction_type_id)
  WHERE deduction_type_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_compensation_idx
  ON awcms_hr_payroll_run_lines (tenant_id, compensation_id)
  WHERE compensation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_created_by_idx
  ON awcms_hr_payroll_run_lines (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_removed_by_idx
  ON awcms_hr_payroll_run_lines (tenant_id, removed_by) WHERE removed_by IS NOT NULL;

-- 4. The event log of a run ----------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_run_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  run_id uuid NOT NULL,
  seq integer NOT NULL,
  from_status text,
  to_status text NOT NULL,
  calculation_revision bigint NOT NULL,
  sod_mode text,
  actor_tenant_user_id uuid NOT NULL,
  reason_code text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT awcms_hr_payroll_run_events_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_events_seq_key UNIQUE (tenant_id, run_id, seq),
  -- A run reaches a state once per calculation, so a step has one event.
  CONSTRAINT awcms_hr_payroll_run_events_step_key
    UNIQUE (tenant_id, run_id, to_status, calculation_revision),
  CONSTRAINT awcms_hr_payroll_run_events_numbers_check
    CHECK (seq > 0 AND calculation_revision >= 0),
  CONSTRAINT awcms_hr_payroll_run_events_status_check
    CHECK (to_status IN ('draft', 'calculated', 'approved', 'finalized', 'paid',
                         'cancelled')
           AND (from_status IS NULL
                OR from_status IN ('draft', 'calculated', 'approved', 'finalized'))),
  CONSTRAINT awcms_hr_payroll_run_events_sod_mode_check
    CHECK (sod_mode IS NULL OR sod_mode IN ('strict', 'relaxed')),
  CONSTRAINT awcms_hr_payroll_run_events_reason_check
    CHECK (reason_code IS NULL OR reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_payroll_run_events_run_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_run_events_actor_fkey
    FOREIGN KEY (tenant_id, actor_tenant_user_id)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_events_actor_idx
  ON awcms_hr_payroll_run_events (tenant_id, actor_tenant_user_id);

-- 5. Row-level security and privileges -----------------------------------------
ALTER TABLE awcms_hr_payroll_deduction_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_deduction_types FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_deduction_types_tenant_isolation
  ON awcms_hr_payroll_deduction_types
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_runs_tenant_isolation
  ON awcms_hr_payroll_runs
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_run_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_run_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_run_lines_tenant_isolation
  ON awcms_hr_payroll_run_lines
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_run_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_run_events FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_run_events_tenant_isolation
  ON awcms_hr_payroll_run_events
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_hr_payroll_deduction_types FROM awcms_app;
-- Nothing writes a run, a line or an event yet, so the application only reads them.
-- Issue #960 grants what its routes need: INSERT and UPDATE on runs, INSERT and UPDATE
-- (removed_at) on lines, INSERT on events. Never DELETE.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_runs FROM awcms_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_run_lines FROM awcms_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_run_events FROM awcms_app;
REVOKE ALL ON awcms_hr_payroll_deduction_types FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_runs FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_run_lines FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_run_events FROM awcms_worker;

-- 6. Shared functions ----------------------------------------------------------

-- The figures of a run, computed from the lines that were not removed: the only place
-- that adds them up. The digest covers the id and the content of each line in a fixed
-- order. A line that is removed and written again word for word has another id, so it
-- blocks an approval like any other change, and its new author cannot go unnoticed.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_figures(
  p_tenant uuid, p_run uuid,
  OUT line_count integer, OUT employee_count integer,
  OUT gross_total numeric, OUT deduction_total numeric,
  OUT withholding_total numeric, OUT employer_total numeric,
  OUT net_total numeric, OUT totals_digest text
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  SELECT count(*)::integer,
         count(DISTINCT c.employment_id)::integer,
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'earning'), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'deduction'), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'withholding'), 0),
         COALESCE(sum(c.amount)
           FILTER (WHERE c.element_kind = 'employer_contribution'), 0),
         encode(sha256(convert_to(
           COALESCE(string_agg(c.content, chr(10) ORDER BY c.content COLLATE "C"), ''),
           'UTF8')), 'hex')
    INTO line_count, employee_count, gross_total, deduction_total,
         withholding_total, employer_total, totals_digest
    FROM (
      SELECT l.employment_id, l.element_kind, l.amount,
             jsonb_build_array(
               l.id, l.employment_id, l.element_kind, l.element_code, l.amount::text,
               l.basis, l.worked_minutes, l.units::text, l.deduction_type_id,
               l.evidence_ref, l.compensation_id
             )::text AS content
        FROM awcms_hr_payroll_run_lines l
       WHERE l.tenant_id = p_tenant AND l.run_id = p_run
         AND l.removed_at IS NULL
    ) c;

  net_total := gross_total - deduction_total - withholding_total;
END;
$awcms_hr_payroll$;

-- Does this run pay the person behind a login? By the employment as it is today and
-- by the login the line recorded.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_pays(
  p_tenant uuid, p_run uuid, p_user uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN EXISTS (
    SELECT 1
      FROM (
        SELECT DISTINCT l.employment_id, l.payee_tenant_user_id
          FROM awcms_hr_payroll_run_lines l
         WHERE l.tenant_id = p_tenant AND l.run_id = p_run
           AND l.removed_at IS NULL
      ) paid
     WHERE awcms_hr_payroll_is_payee(p_tenant, p_user, paid.employment_id)
        OR (paid.payee_tenant_user_id IS NOT NULL
            AND awcms_hr_payroll_same_person(
                  p_tenant, p_user, paid.payee_tenant_user_id))
  );
END;
$awcms_hr_payroll$;

-- Did this person calculate the run, or write or remove a line of it? A removed line
-- counts: leaving a deduction out decides the pay as much as writing one.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_prepared_by(
  p_tenant uuid, p_run uuid, p_calculated_by uuid, p_user uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN awcms_hr_payroll_same_person(p_tenant, p_user, p_calculated_by)
    OR EXISTS (
      SELECT 1
        FROM (
          SELECT l.created_by AS user_id
            FROM awcms_hr_payroll_run_lines l
           WHERE l.tenant_id = p_tenant AND l.run_id = p_run
          UNION
          SELECT l.removed_by
            FROM awcms_hr_payroll_run_lines l
           WHERE l.tenant_id = p_tenant AND l.run_id = p_run
             AND l.removed_by IS NOT NULL
        ) preparer
       WHERE awcms_hr_payroll_same_person(p_tenant, p_user, preparer.user_id)
    );
END;
$awcms_hr_payroll$;

-- 7. Guards --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_hr_payroll_deduction_types_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_deduction_types: payroll records are never deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_deduction_types: a type is born a draft (Issue #957)'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['status', 'published_at', 'published_by',
                              'retired_at', 'retired_by'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'published_at', 'published_by',
                              'retired_at', 'retired_by']) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_deduction_types row %: the facts of a type are immutable (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NOT ((OLD.status = 'draft' AND NEW.status IN ('published', 'retired'))
            OR (OLD.status = 'published' AND NEW.status = 'retired')) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_deduction_types row %: % -> % is not a permitted transition (Issue #957)',
        OLD.id, OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF (TG_OP = 'INSERT' AND num_nonnulls(NEW.version, NEW.created_by,
        NEW.published_at, NEW.published_by, NEW.retired_at, NEW.retired_by) > 0)
     OR (TG_OP = 'UPDATE' AND (
        NEW.published_at IS DISTINCT FROM OLD.published_at
        OR NEW.published_by IS DISTINCT FROM OLD.published_by
        OR NEW.retired_at IS NOT NULL OR NEW.retired_by IS NOT NULL)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_deduction_types: a stamp or a number is written by the database only (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);
  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

  IF TG_OP = 'INSERT' THEN
    NEW.version := 1 + COALESCE(
      (SELECT max(t.version) FROM awcms_hr_payroll_deduction_types t
        WHERE t.tenant_id = NEW.tenant_id AND t.code = NEW.code),
      0
    );
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
  ELSIF NEW.status = 'published' THEN
    IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.created_by) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_deduction_types row %: the person who drafted it cannot publish it (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.published_by := v_actor;
    NEW.published_at := clock_timestamp();
  ELSE
    NEW.retired_by := v_actor;
    NEW.retired_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_period_status text;
  v_may_send text[];
  v_now record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs: payroll records are never deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  -- a. A new run: an empty draft of an open period.
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs: a run is born a draft (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    IF jsonb_strip_nulls(to_jsonb(NEW)
         - ARRAY['id', 'tenant_id', 'period_id', 'kind', 'currency_code', 'status',
                 'created_at'])
       <> '{"calculation_revision": 0}'::jsonb THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs: a figure, a number or a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    v_actor := awcms_hr_payroll_actor(NEW.tenant_id);
    -- Exclusive: it numbers the run and waits for a period that is being locked.
    PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

    SELECT p.status INTO v_period_status
      FROM awcms_hr_payroll_periods p
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.period_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs: the period was not found (Issue #957)'
        USING ERRCODE = '23503';
    ELSIF v_period_status <> 'open' THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs: the period is % (Issue #957)',
        v_period_status
        USING ERRCODE = '55000';
    END IF;

    NEW.run_no := 1 + COALESCE(
      (SELECT max(r.run_no) FROM awcms_hr_payroll_runs r
        WHERE r.tenant_id = NEW.tenant_id AND r.period_id = NEW.period_id),
      0
    );
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- b. A step. Only the listed ones exist; `calculated` to itself is a calculation.
  IF NOT ((OLD.status = 'draft' AND NEW.status IN ('calculated', 'cancelled'))
          OR (OLD.status = 'calculated'
              AND NEW.status IN ('calculated', 'approved', 'cancelled'))
          OR (OLD.status = 'approved' AND NEW.status IN ('finalized', 'cancelled'))
          OR (OLD.status = 'finalized' AND NEW.status = 'paid')) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: % -> % is not a permitted transition (Issue #957)',
      OLD.id, OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;

  v_may_send := ARRAY['status', CASE NEW.status
    WHEN 'approved' THEN 'approved_revision'
    WHEN 'finalized' THEN 'finalized_revision'
    WHEN 'cancelled' THEN 'cancel_reason_code'
    ELSE 'status'
  END];

  IF (to_jsonb(NEW) - v_may_send) IS DISTINCT FROM (to_jsonb(OLD) - v_may_send) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: a fact, a figure or a stamp is written by the database only (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

  IF NEW.status = 'cancelled' THEN
    IF NEW.cancel_reason_code IS NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: to cancel a run needs a reason code (Issue #957)', OLD.id
        USING ERRCODE = '23514';
    END IF;

    PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, false);
    NEW.cancelled_by := v_actor;
    NEW.cancelled_at := clock_timestamp();
    RETURN NEW;
  END IF;

  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, NEW.status = 'calculated');

  IF awcms_hr_payroll_run_pays(NEW.tenant_id, OLD.id, v_actor) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the run pays the person who acts (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  SELECT * INTO v_now FROM awcms_hr_payroll_run_figures(NEW.tenant_id, OLD.id);

  -- c. A calculation: new figures, the next revision, the mode of today.
  IF NEW.status = 'calculated' THEN
    IF v_now.line_count = 0 THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs row %: the run has no lines (Issue #957)', OLD.id
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM awcms_hr_payroll_run_lines l
       WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.id
         AND l.removed_at IS NULL
       GROUP BY l.employment_id
      HAVING sum(CASE l.element_kind
                   WHEN 'earning' THEN l.amount
                   WHEN 'deduction' THEN -l.amount
                   WHEN 'withholding' THEN -l.amount
                   ELSE 0
                 END) < 0
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: the run would pay somebody less than nothing (Issue #957)', OLD.id
        USING ERRCODE = '23514';
    END IF;

    IF OLD.kind = 'regular' AND EXISTS (
      SELECT 1
        FROM awcms_hr_payroll_runs r
        JOIN awcms_hr_payroll_run_lines theirs
          ON theirs.tenant_id = r.tenant_id AND theirs.run_id = r.id
        JOIN awcms_hr_payroll_run_lines ours
          ON ours.tenant_id = theirs.tenant_id
         AND ours.employment_id = theirs.employment_id
       WHERE r.tenant_id = NEW.tenant_id AND r.period_id = OLD.period_id
         AND r.id <> OLD.id AND r.kind = 'regular'
         AND r.status IN ('calculated', 'approved', 'finalized', 'paid')
         AND ours.run_id = OLD.id
         AND ours.removed_at IS NULL AND theirs.removed_at IS NULL
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: an employee is already in another regular run of this period (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.calculation_revision := OLD.calculation_revision + 1;
    NEW.sod_mode := awcms_hr_payroll_sod_mode(NEW.tenant_id);
    NEW.line_count := v_now.line_count;
    NEW.employee_count := v_now.employee_count;
    NEW.gross_total := v_now.gross_total;
    NEW.deduction_total := v_now.deduction_total;
    NEW.withholding_total := v_now.withholding_total;
    NEW.employer_total := v_now.employer_total;
    NEW.net_total := v_now.net_total;
    NEW.totals_digest := v_now.totals_digest;
    NEW.calculated_by := v_actor;
    NEW.calculated_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- d. Approve, finalize and pay: for the figures of the calculation, nothing else.
  IF (NEW.status = 'approved'
      AND NEW.approved_revision IS DISTINCT FROM OLD.calculation_revision)
     OR (NEW.status = 'finalized'
         AND NEW.finalized_revision IS DISTINCT FROM OLD.calculation_revision) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: this is not the current calculation revision (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF (v_now.line_count, v_now.employee_count, v_now.gross_total,
      v_now.deduction_total, v_now.withholding_total, v_now.employer_total,
      v_now.net_total, v_now.totals_digest)
     IS DISTINCT FROM
     (OLD.line_count, OLD.employee_count, OLD.gross_total, OLD.deduction_total,
      OLD.withholding_total, OLD.employer_total, OLD.net_total, OLD.totals_digest) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the run was changed after the calculation (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'approved' THEN
    IF awcms_hr_payroll_run_prepared_by(
         NEW.tenant_id, OLD.id, OLD.calculated_by, v_actor) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: the person who wrote or removed a line or calculated it cannot approve it (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM awcms_hr_payroll_run_lines l
        JOIN awcms_hr_payroll_deduction_types t
          ON t.tenant_id = l.tenant_id AND t.id = l.deduction_type_id
       WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.id
         AND l.removed_at IS NULL AND t.status <> 'published'
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: a line uses a withdrawn deduction type (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.approved_by := v_actor;
    NEW.approved_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- Anything but a stored `relaxed` is strict.
  IF OLD.sod_mode IS DISTINCT FROM 'relaxed'
     AND awcms_hr_payroll_run_prepared_by(
           NEW.tenant_id, OLD.id, OLD.calculated_by, v_actor) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the person who wrote or removed a line or calculated it cannot % it (Issue #957)',
      OLD.id, CASE NEW.status WHEN 'finalized' THEN 'finalize' ELSE 'pay' END
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'finalized' THEN
    NEW.finalized_by := v_actor;
    NEW.finalized_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.approved_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the person who approved it cannot pay it (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF OLD.sod_mode IS DISTINCT FROM 'relaxed'
     AND awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.finalized_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the person who finalized it cannot pay it (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.paid_by := v_actor;
  NEW.paid_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_line awcms_hr_payroll_run_lines%ROWTYPE;
  v_run awcms_hr_payroll_runs%ROWTYPE;
  v_emp awcms_hr_employments%ROWTYPE;
  v_period_ends_on date;
  v_evidence_scope text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines row %: payroll records are never deleted (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.removed_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines row %: the line was removed (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    -- `removed_at` says that the line goes. When and by whom is written below.
    IF NEW.removed_at IS NULL
       OR (to_jsonb(NEW) - 'removed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'removed_at') THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines row %: a line is removed and written again, never edited (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- An older snapshot would not see an approval that was committed since.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll: payroll writes require READ COMMITTED isolation (Issue #957)'
      USING ERRCODE = '25000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.created_by, NEW.payee_tenant_user_id,
                    NEW.removed_at, NEW.removed_by) > 0 THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    v_line := NEW;
  ELSE
    v_line := OLD;
  END IF;

  v_actor := awcms_hr_payroll_actor(v_line.tenant_id);

  -- First lock, before anything is judged: an approval waits here, or we do.
  SELECT * INTO v_run
    FROM awcms_hr_payroll_runs
   WHERE tenant_id = v_line.tenant_id AND id = v_line.run_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'awcms_hr_payroll_run_lines: the run was not found (Issue #957)'
      USING ERRCODE = '23503';
  END IF;

  IF v_run.status NOT IN ('draft', 'calculated') THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: the lines of a run in % are closed (Issue #957)', v_run.status
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT p.ends_on INTO v_period_ends_on
      FROM awcms_hr_payroll_periods p
     WHERE p.tenant_id = v_run.tenant_id AND p.id = v_run.period_id;

    SELECT * INTO v_emp
      FROM awcms_hr_employments
     WHERE tenant_id = v_line.tenant_id AND id = v_line.employment_id;

    IF NOT FOUND OR v_emp.deleted_at IS NOT NULL
       OR v_emp.hired_on > v_period_ends_on THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: the employment was not found, or it starts after the period (Issue #957)'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF awcms_hr_payroll_is_payee(v_line.tenant_id, v_actor, v_line.employment_id)
     OR (v_line.payee_tenant_user_id IS NOT NULL
         AND awcms_hr_payroll_same_person(
               v_line.tenant_id, v_actor, v_line.payee_tenant_user_id)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: the line pays the person who acts (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.removed_at := clock_timestamp();
    NEW.removed_by := v_actor;
    RETURN NEW;
  END IF;

  IF NEW.element_kind = 'deduction' AND NEW.deduction_type_id IS NOT NULL THEN
    SELECT t.evidence_scope INTO v_evidence_scope
      FROM awcms_hr_payroll_deduction_types t
     WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.deduction_type_id
       AND t.status = 'published';

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: this is not a published deduction type (Issue #957)'
        USING ERRCODE = '23514';
    END IF;

    IF v_evidence_scope = 'line' AND NEW.evidence_ref IS NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: a line of this deduction type needs its own evidence (Issue #957)'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.compensation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM awcms_hr_compensation c
     WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.compensation_id
       AND c.employment_id = NEW.employment_id
       AND c.status = 'approved'
       AND c.currency_code = v_run.currency_code
       AND c.effective_from <= v_period_ends_on
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: this is not an approved compensation version of the employment for this period and currency (Issue #957)'
      USING ERRCODE = '23514';
  END IF;

  NEW.payee_tenant_user_id := v_emp.tenant_user_id;
  NEW.created_by := v_actor;
  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

-- Writes the log. The row of the run is locked by the step itself, so `seq` cannot
-- be taken twice.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_log()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  INSERT INTO awcms_hr_payroll_run_events
    (tenant_id, run_id, seq, from_status, to_status, calculation_revision, sod_mode,
     actor_tenant_user_id, reason_code)
  VALUES (
    NEW.tenant_id, NEW.id,
    1 + COALESCE((SELECT max(e.seq) FROM awcms_hr_payroll_run_events e
                   WHERE e.tenant_id = NEW.tenant_id AND e.run_id = NEW.id), 0),
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END,
    NEW.status, NEW.calculation_revision, NEW.sod_mode,
    awcms_hr_payroll_actor(NEW.tenant_id), NEW.cancel_reason_code
  );

  RETURN NULL;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_events_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_last_seq integer;
  v_last_status text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_events: the event log is append-only (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  SELECT e.seq, e.to_status INTO v_last_seq, v_last_status
    FROM awcms_hr_payroll_run_events e
   WHERE e.tenant_id = NEW.tenant_id AND e.run_id = NEW.run_id
   ORDER BY e.seq DESC
   LIMIT 1;

  -- An event repeats what the run says about the step it is in, and follows the last
  -- one. The run writes its event with the step, so an INSERT from anywhere else either
  -- differs from the run or is a second event of a step (the step key refuses it).
  IF NEW.seq IS DISTINCT FROM COALESCE(v_last_seq, 0) + 1
     OR NEW.from_status IS DISTINCT FROM v_last_status
     OR NOT EXISTS (
       SELECT 1 FROM awcms_hr_payroll_runs r
        WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
          AND r.status = NEW.to_status
          AND r.calculation_revision = NEW.calculation_revision
          AND r.sod_mode IS NOT DISTINCT FROM NEW.sod_mode
          AND r.cancel_reason_code IS NOT DISTINCT FROM NEW.reason_code
          AND NEW.actor_tenant_user_id = CASE r.status
                WHEN 'draft' THEN r.created_by
                WHEN 'calculated' THEN r.calculated_by
                WHEN 'approved' THEN r.approved_by
                WHEN 'finalized' THEN r.finalized_by
                WHEN 'paid' THEN r.paid_by
                WHEN 'cancelled' THEN r.cancelled_by
              END
     ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_events: an event is written only by the run (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  NEW.occurred_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

-- What sql/1151 could not say yet. Fires after its guard (triggers fire by name), so
-- the tenant lock is held and no run can start meanwhile.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_periods_runs_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF NEW.status = 'locked' AND EXISTS (
    SELECT 1 FROM awcms_hr_payroll_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.period_id = NEW.id
       AND r.status IN ('draft', 'calculated', 'approved')
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_periods row %: the period still has an open run (Issue #957)', NEW.id
      USING ERRCODE = '55000';
  END IF;

  -- In any state, a cancelled one included: a run keeps the month it was made for.
  IF NEW.status = 'voided' AND EXISTS (
    SELECT 1 FROM awcms_hr_payroll_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.period_id = NEW.id
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_periods row %: a run refers to the period (Issue #957)', NEW.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_deduction_types_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_deduction_types
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_deduction_types_guard();
CREATE TRIGGER awcms_hr_payroll_deduction_types_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_deduction_types
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_runs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_guard();
CREATE TRIGGER awcms_hr_payroll_runs_log
  AFTER INSERT OR UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_log();
CREATE TRIGGER awcms_hr_payroll_runs_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_runs
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_run_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_run_lines
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_run_lines_guard();
CREATE TRIGGER awcms_hr_payroll_run_lines_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_run_lines
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_run_events_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_run_events
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_run_events_guard();
CREATE TRIGGER awcms_hr_payroll_run_events_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_run_events
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_periods_runs_guard
  BEFORE UPDATE ON awcms_hr_payroll_periods
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_periods_runs_guard();

COMMENT ON TABLE awcms_hr_payroll_deduction_types IS
  'payroll-boundary: Issue #957 / ADR-0132 — internal. Deduction types of a tenant with the legal ground it relies on, in versions: drafted by one person, published by another, never edited. No person and no amount.';
COMMENT ON TABLE awcms_hr_payroll_runs IS
  'payroll-boundary: Issue #957 / ADR-0136 — RESTRICTED (the total of a run with one employee is that person''s pay). Steps, persons, figures and the segregation mode are written by triggers; an approval counts for one calculation revision.';
COMMENT ON TABLE awcms_hr_payroll_run_lines IS
  'payroll-boundary: Issue #957 / ADR-0132 — CONFIDENTIAL (a person''s pay). Written, or marked as removed, only while the run is draft or calculated; never edited or deleted, never by the person who is paid.';
COMMENT ON TABLE awcms_hr_payroll_run_events IS
  'payroll-boundary: Issue #957 / ADR-0136 — internal. The append-only log of the steps of a run, written by the trigger of the run: who, when, which revision and mode. No amount.';
