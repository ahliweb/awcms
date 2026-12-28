-- `hr_payroll` phase 3, third slice: the reversal of a payroll run and the recovery of
-- an overpayment (Issue #957, ADR-0136 Amendment A1, accepted 27 December 2026;
-- `docs/awcms/hr-payroll.md` sections 7.4, 7.5 and 9). No route writes any of it yet
-- (Issue #960).
--
-- ## How a paid run is corrected
--
--   1. A REVERSAL is a run of its own that points at the original. Its lines are the
--      exact negation of the original's lines. For everybody who was paid it also
--      carries one CLAIM: a `recovery` line with what the person holds, as a negative
--      amount. A claim is not part of the net total. A reversal moves no money, so it
--      ends at `finalized`; that step turns the original into `reversed`.
--   2. A REPLACEMENT is a run with the correct figures that names the first original in
--      `corrects_run_id`. It sets the claims of that chain off in full, so it pays only
--      what the person has not received yet. That is no deduction from pay: the person
--      already has this money.
--   3. What is left of a claim is NETTED in any later run, after an approval of its own
--      that names the clause of the contract or the company rules.
--
-- A run that was never paid creates no claim.
--
-- ## The limit
--
-- In a run that is not a reversal, all deductions of an employee together, netted
-- claims included, take at most half of the payment (PP 36/2021 article 65, the
-- project's own reading). The payment is counted as earnings less withholding, the
-- smaller of the two readings. The rest stays on the claim: `recovery_remaining`.
--
-- ## Who
--
-- The person who asks for a reversal neither paid the original, nor writes a line of
-- the reversal, calculates or approves it. Whoever paid the original does not approve
-- it. Nobody takes a step of a reversal of their own pay. The person who approves a
-- netting did not prepare or ask for the reversal, and does not write the line that
-- uses the approval. The person who asked for a reversal may finalize it (owner,
-- 28 December 2026).
--
-- ## Locks
--
-- As in sql/1153, with one more: a step of a reversal locks the original after its own
-- row and BEFORE the tenant lock. While a reversal is open its original cannot be paid.
--
-- ## Classification
--
-- The new table holds a clause and two stamps, no amount. It is payroll family all the
-- same, because a row says that a person was overpaid.

-- 1. Runs ----------------------------------------------------------------------
ALTER TABLE awcms_hr_payroll_runs
  -- The run this reversal undoes.
  ADD COLUMN IF NOT EXISTS reverses_run_id uuid,
  -- The first original of the chain a reversal or a replacement belongs to.
  ADD COLUMN IF NOT EXISTS corrects_run_id uuid,
  -- On a reversal: who paid the original. Empty when nobody did.
  ADD COLUMN IF NOT EXISTS reverses_paid_by uuid,
  -- Recoveries set off in this run. Zero or less, except in a reversal.
  ADD COLUMN IF NOT EXISTS recovery_total numeric(24,4),
  -- On a reversal: what was paid and has to come back. Zero or less, outside the net.
  ADD COLUMN IF NOT EXISTS claim_total numeric(24,4),
  -- On an original: who asked for its reversal, and when it took effect.
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reversed_by uuid;

-- No route could write a run before this migration, so there is no calculated run without
-- the two new totals. If there is one, whatever its status is by now (also cancelled), the
-- constraint below refuses it and the migration stops.
ALTER TABLE awcms_hr_payroll_runs
  DROP CONSTRAINT awcms_hr_payroll_runs_kind_check,
  DROP CONSTRAINT awcms_hr_payroll_runs_status_check,
  DROP CONSTRAINT awcms_hr_payroll_runs_figures_check,
  DROP CONSTRAINT awcms_hr_payroll_runs_lifecycle_check;

ALTER TABLE awcms_hr_payroll_runs
  ADD CONSTRAINT awcms_hr_payroll_runs_kind_check
    CHECK (kind IN ('regular', 'off_cycle', 'reversal')),
  ADD CONSTRAINT awcms_hr_payroll_runs_status_check
    CHECK (status IN ('draft', 'calculated', 'approved', 'finalized', 'paid',
                      'cancelled', 'reversed')),
  ADD CONSTRAINT awcms_hr_payroll_runs_reversal_check
    CHECK (
      (kind = 'reversal') = (reverses_run_id IS NOT NULL)
      AND (kind <> 'reversal' OR corrects_run_id IS NOT NULL)
      AND (kind = 'reversal' OR reverses_paid_by IS NULL)
      AND (kind <> 'reversal' OR status NOT IN ('paid', 'reversed'))
      AND reverses_run_id <> id
      AND corrects_run_id <> id
    ),
  ADD CONSTRAINT awcms_hr_payroll_runs_figures_check
    CHECK (
      calculation_revision >= 0
      AND num_nonnulls(sod_mode, totals_digest, line_count, employee_count,
                       gross_total, deduction_total, withholding_total,
                       employer_total, recovery_total, claim_total, net_total,
                       calculated_at, calculated_by)
        = CASE WHEN calculation_revision = 0 THEN 0 ELSE 13 END
      AND net_total = gross_total - deduction_total - withholding_total
                      + recovery_total
      AND (kind = 'reversal' OR (recovery_total <= 0 AND claim_total = 0))
    ),
  ADD CONSTRAINT awcms_hr_payroll_runs_lifecycle_check
    CHECK (
      (status <> 'draft' OR calculation_revision = 0)
      AND (status IN ('draft', 'cancelled') OR calculation_revision > 0)
      AND num_nonnulls(approved_at, approved_by, approved_revision) IN (0, 3)
      AND (status NOT IN ('draft', 'calculated') OR approved_at IS NULL)
      AND (status NOT IN ('approved', 'finalized', 'paid', 'reversed')
           OR approved_at IS NOT NULL)
      AND (approved_revision IS NULL OR approved_revision = calculation_revision)
      AND num_nonnulls(finalized_at, finalized_by, finalized_revision)
        = CASE WHEN status IN ('finalized', 'paid', 'reversed') THEN 3 ELSE 0 END
      AND (finalized_revision IS NULL OR finalized_revision = calculation_revision)
      -- A reversed run keeps the stamp of its payment, if it was paid.
      AND num_nonnulls(paid_at, paid_by) IN (0, 2)
      AND (status <> 'paid' OR paid_at IS NOT NULL)
      AND (status IN ('paid', 'reversed') OR paid_at IS NULL)
      AND num_nonnulls(reversed_at, reversed_by)
        = CASE WHEN status = 'reversed' THEN 2 ELSE 0 END
      AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason_code)
        = CASE WHEN status = 'cancelled' THEN 3 ELSE 0 END
    ),
  -- The pairs of Amendment A1, by login, in both modes. On a reversal `created_by` is
  -- the person who asked for it.
  ADD CONSTRAINT awcms_hr_payroll_runs_requester_check
    CHECK (kind <> 'reversal'
           OR ((calculated_by IS NULL OR calculated_by <> created_by)
               AND (approved_by IS NULL OR approved_by <> created_by)
               AND (reverses_paid_by IS NULL OR reverses_paid_by <> created_by))),
  ADD CONSTRAINT awcms_hr_payroll_runs_reversal_approver_not_payer_check
    CHECK (approved_by IS NULL OR reverses_paid_by IS NULL
           OR approved_by <> reverses_paid_by),
  ADD CONSTRAINT awcms_hr_payroll_runs_requester_not_payer_check
    CHECK (reversed_by IS NULL OR paid_by IS NULL OR reversed_by <> paid_by),
  ADD CONSTRAINT awcms_hr_payroll_runs_reverses_fkey
    FOREIGN KEY (tenant_id, reverses_run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  ADD CONSTRAINT awcms_hr_payroll_runs_corrects_fkey
    FOREIGN KEY (tenant_id, corrects_run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  ADD CONSTRAINT awcms_hr_payroll_runs_reverses_paid_by_fkey
    FOREIGN KEY (tenant_id, reverses_paid_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  ADD CONSTRAINT awcms_hr_payroll_runs_reversed_by_fkey
    FOREIGN KEY (tenant_id, reversed_by)
    REFERENCES awcms_tenant_users (tenant_id, id);

-- A run is reversed once, and has one replacement at a time.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_runs_one_reversal_key
  ON awcms_hr_payroll_runs (tenant_id, reverses_run_id)
  WHERE reverses_run_id IS NOT NULL AND status <> 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_runs_one_replacement_key
  ON awcms_hr_payroll_runs (tenant_id, corrects_run_id)
  WHERE corrects_run_id IS NOT NULL AND kind <> 'reversal'
    AND status NOT IN ('cancelled', 'reversed');
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_reverses_idx
  ON awcms_hr_payroll_runs (tenant_id, reverses_run_id)
  WHERE reverses_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_corrects_idx
  ON awcms_hr_payroll_runs (tenant_id, corrects_run_id)
  WHERE corrects_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_reverses_paid_by_idx
  ON awcms_hr_payroll_runs (tenant_id, reverses_paid_by)
  WHERE reverses_paid_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_runs_reversed_by_idx
  ON awcms_hr_payroll_runs (tenant_id, reversed_by) WHERE reversed_by IS NOT NULL;

-- 2. Lines ---------------------------------------------------------------------
--
-- A `recovery` line is one of three things:
--   * a claim, in a reversal: no reference;
--   * a netted part of a claim, in a later run: `recovers_line_id`;
--   * the negation of such a part, in a reversal: `reverses_line_id`.
ALTER TABLE awcms_hr_payroll_run_lines
  ADD COLUMN IF NOT EXISTS reverses_line_id uuid,
  ADD COLUMN IF NOT EXISTS recovers_line_id uuid,
  -- What was left of the claim when this line was written: a snapshot, written by the
  -- trigger. `awcms_hr_payroll_claim_rest` says what is open now.
  ADD COLUMN IF NOT EXISTS recovery_remaining numeric(20,4);

ALTER TABLE awcms_hr_payroll_run_lines
  DROP CONSTRAINT awcms_hr_payroll_run_lines_element_kind_check,
  DROP CONSTRAINT awcms_hr_payroll_run_lines_amount_check;

ALTER TABLE awcms_hr_payroll_run_lines
  ADD CONSTRAINT awcms_hr_payroll_run_lines_element_kind_check
    CHECK (element_kind IN ('earning', 'deduction', 'withholding',
                            'employer_contribution', 'recovery')),
  -- NaN sorts above every number, so the upper bound refuses it.
  ADD CONSTRAINT awcms_hr_payroll_run_lines_amount_check
    CHECK (amount > -1000000000000 AND amount < 1000000000000
           AND (reverses_line_id IS NOT NULL
                OR CASE WHEN element_kind = 'recovery' THEN amount < 0
                        ELSE amount >= 0 END)),
  ADD CONSTRAINT awcms_hr_payroll_run_lines_recovery_check
    CHECK ((recovers_line_id IS NULL
            OR (element_kind = 'recovery' AND reverses_line_id IS NULL))
           AND (recovers_line_id IS NULL) = (recovery_remaining IS NULL)
           AND (recovery_remaining IS NULL OR recovery_remaining >= 0)),
  ADD CONSTRAINT awcms_hr_payroll_run_lines_reverses_fkey
    FOREIGN KEY (tenant_id, reverses_line_id)
    REFERENCES awcms_hr_payroll_run_lines (tenant_id, id),
  ADD CONSTRAINT awcms_hr_payroll_run_lines_recovers_fkey
    FOREIGN KEY (tenant_id, recovers_line_id)
    REFERENCES awcms_hr_payroll_run_lines (tenant_id, id);

-- A removed line gives its place back.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_one_negation_key
  ON awcms_hr_payroll_run_lines (tenant_id, reverses_line_id, run_id)
  WHERE reverses_line_id IS NOT NULL AND removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_one_netting_key
  ON awcms_hr_payroll_run_lines (tenant_id, recovers_line_id, run_id)
  WHERE recovers_line_id IS NOT NULL AND removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_one_claim_key
  ON awcms_hr_payroll_run_lines (tenant_id, employment_id, run_id)
  WHERE element_kind = 'recovery' AND recovers_line_id IS NULL
    AND reverses_line_id IS NULL AND removed_at IS NULL;

-- The log gains the step of an original that was reversed.
ALTER TABLE awcms_hr_payroll_run_events
  DROP CONSTRAINT awcms_hr_payroll_run_events_status_check;
ALTER TABLE awcms_hr_payroll_run_events
  ADD CONSTRAINT awcms_hr_payroll_run_events_status_check
    CHECK (to_status IN ('draft', 'calculated', 'approved', 'finalized', 'paid',
                         'cancelled', 'reversed')
           AND (from_status IS NULL
                OR from_status IN ('draft', 'calculated', 'approved', 'finalized',
                                   'paid')));

-- 3. The approval of a netting -------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_recovery_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  recovery_line_id uuid NOT NULL,
  -- The clause of the contract, the company rules or the collective agreement that
  -- allows it, in the tenant's own words.
  agreement_clause text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid NOT NULL,
  CONSTRAINT awcms_hr_payroll_recovery_approvals_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_recovery_approvals_line_key
    UNIQUE (tenant_id, recovery_line_id),
  CONSTRAINT awcms_hr_payroll_recovery_approvals_clause_check
    CHECK (char_length(agreement_clause) BETWEEN 3 AND 300
           AND agreement_clause = btrim(agreement_clause)
           AND agreement_clause !~ '[[:cntrl:]]'),
  CONSTRAINT awcms_hr_payroll_recovery_approvals_line_fkey
    FOREIGN KEY (tenant_id, recovery_line_id)
    REFERENCES awcms_hr_payroll_run_lines (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_recovery_approvals_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_recovery_approvals_approved_by_idx
  ON awcms_hr_payroll_recovery_approvals (tenant_id, approved_by);

ALTER TABLE awcms_hr_payroll_recovery_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_recovery_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_recovery_approvals_tenant_isolation
  ON awcms_hr_payroll_recovery_approvals
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- No route writes an approval yet; Issue #960 grants INSERT.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_recovery_approvals
  FROM awcms_app;
REVOKE ALL ON awcms_hr_payroll_recovery_approvals FROM awcms_worker;

-- 4. Shared functions ----------------------------------------------------------

-- New result columns, so the function of sql/1153 has to be dropped first. The digest
-- covers the new references too.
DROP FUNCTION awcms_hr_payroll_run_figures(uuid, uuid);
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_figures(
  p_tenant uuid, p_run uuid,
  OUT line_count integer, OUT employee_count integer,
  OUT gross_total numeric, OUT deduction_total numeric,
  OUT withholding_total numeric, OUT employer_total numeric,
  OUT recovery_total numeric, OUT claim_total numeric,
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
         COALESCE(sum(c.amount)
           FILTER (WHERE c.element_kind = 'recovery' AND NOT c.is_claim), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.is_claim), 0),
         encode(sha256(convert_to(
           COALESCE(string_agg(c.content, chr(10) ORDER BY c.content COLLATE "C"), ''),
           'UTF8')), 'hex')
    INTO line_count, employee_count, gross_total, deduction_total,
         withholding_total, employer_total, recovery_total, claim_total, totals_digest
    FROM (
      SELECT l.employment_id, l.element_kind, l.amount,
             (l.element_kind = 'recovery' AND l.recovers_line_id IS NULL
              AND l.reverses_line_id IS NULL) AS is_claim,
             jsonb_build_array(
               l.id, l.employment_id, l.element_kind, l.element_code, l.amount::text,
               l.basis, l.worked_minutes, l.units::text, l.deduction_type_id,
               l.evidence_ref, l.compensation_id, l.reverses_line_id,
               l.recovers_line_id, l.recovery_remaining::text
             )::text AS content
        FROM awcms_hr_payroll_run_lines l
       WHERE l.tenant_id = p_tenant AND l.run_id = p_run
         AND l.removed_at IS NULL
    ) c;

  net_total := gross_total - deduction_total - withholding_total + recovery_total;
END;
$awcms_hr_payroll$;

-- What is open on a claim, counting the lines that were written before the given one,
-- or all of them. A line counts while it was not removed and its run is neither
-- cancelled nor reversed, so a reversal of the run gives its part back.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_claim_rest(
  p_tenant uuid, p_claim uuid, p_before_at timestamptz, p_before_id uuid
)
RETURNS numeric
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN -(SELECT claim.amount FROM awcms_hr_payroll_run_lines claim
            WHERE claim.tenant_id = p_tenant AND claim.id = p_claim)
    + COALESCE(
        (SELECT sum(l.amount)
           FROM awcms_hr_payroll_run_lines l
           JOIN awcms_hr_payroll_runs r
             ON r.tenant_id = l.tenant_id AND r.id = l.run_id
          WHERE l.tenant_id = p_tenant AND l.recovers_line_id = p_claim
            AND l.removed_at IS NULL
            AND r.status NOT IN ('cancelled', 'reversed')
            AND (p_before_at IS NULL
                 OR (l.created_at, l.id) < (p_before_at, p_before_id))),
        0
      );
END;
$awcms_hr_payroll$;

-- Why a run that is not a reversal must not pay as it stands, or null. Asked at the
-- calculation and again at the approval, because another run may have taken or given
-- back a part of a claim in between.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_recovery_problem(p_tenant uuid, p_run uuid)
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_root uuid;
BEGIN
  SELECT r.corrects_run_id INTO v_root
    FROM awcms_hr_payroll_runs r
   WHERE r.tenant_id = p_tenant AND r.id = p_run;

  IF EXISTS (
    SELECT 1 FROM awcms_hr_payroll_run_lines l
     WHERE l.tenant_id = p_tenant AND l.run_id = p_run
       AND l.removed_at IS NULL AND l.recovers_line_id IS NOT NULL
       AND l.recovery_remaining IS DISTINCT FROM l.amount
         + awcms_hr_payroll_claim_rest(p_tenant, l.recovers_line_id, l.created_at, l.id)
  ) THEN
    RETURN 'a recovery line is out of date, replace it';
  END IF;

  -- Half of the payment for everything that is deducted from it. Money the employee
  -- already holds for this very pay (a replacement) is not deducted from it.
  IF EXISTS (
    SELECT 1 FROM awcms_hr_payroll_run_lines l
     WHERE l.tenant_id = p_tenant AND l.run_id = p_run AND l.removed_at IS NULL
     GROUP BY l.employment_id
    HAVING 2 * sum(CASE
                     WHEN l.element_kind = 'deduction' THEN l.amount
                     WHEN l.element_kind = 'recovery' AND v_root IS NULL THEN -l.amount
                     ELSE 0
                   END)
           > sum(CASE l.element_kind
                   WHEN 'earning' THEN l.amount
                   WHEN 'withholding' THEN -l.amount
                   ELSE 0
                 END)
       AND sum(CASE
                 WHEN l.element_kind = 'deduction' THEN l.amount
                 WHEN l.element_kind = 'recovery' AND v_root IS NULL THEN -l.amount
                 ELSE 0
               END) > 0
  ) THEN
    RETURN 'the deductions of an employee take more than half of the payment';
  END IF;

  IF v_root IS NOT NULL AND EXISTS (
    SELECT 1
      FROM (
        SELECT l.employment_id
          FROM awcms_hr_payroll_run_lines l
         WHERE l.tenant_id = p_tenant AND l.run_id = p_run AND l.removed_at IS NULL
         GROUP BY l.employment_id
        HAVING sum(CASE l.element_kind
                     WHEN 'earning' THEN l.amount
                     WHEN 'recovery' THEN l.amount
                     WHEN 'deduction' THEN -l.amount
                     WHEN 'withholding' THEN -l.amount
                     ELSE 0
                   END) > 0
      ) paid
      JOIN awcms_hr_payroll_run_lines claim
        ON claim.tenant_id = p_tenant AND claim.employment_id = paid.employment_id
       AND claim.element_kind = 'recovery' AND claim.recovers_line_id IS NULL
       AND claim.reverses_line_id IS NULL AND claim.removed_at IS NULL
      JOIN awcms_hr_payroll_runs v
        ON v.tenant_id = claim.tenant_id AND v.id = claim.run_id
       AND v.corrects_run_id = v_root AND v.status = 'finalized'
     WHERE awcms_hr_payroll_claim_rest(p_tenant, claim.id, NULL, NULL) > 0
  ) THEN
    RETURN 'the replacement would pay money the employee already has';
  END IF;

  RETURN NULL;
END;
$awcms_hr_payroll$;

-- 5. Guards --------------------------------------------------------------------
--
-- The functions of sql/1153 with the reversal added.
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
  v_original awcms_hr_payroll_runs%ROWTYPE;
  v_original_starts_on date;
  v_period_starts_on date;
  v_problem text;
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
                 'created_at', 'reverses_run_id', 'corrects_run_id'])
       <> '{"calculation_revision": 0}'::jsonb
       OR (NEW.kind = 'reversal' AND NEW.corrects_run_id IS NOT NULL) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs: a figure, a number or a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

    -- The original first, so that it is not paid or reversed meanwhile.
    IF NEW.reverses_run_id IS NOT NULL OR NEW.corrects_run_id IS NOT NULL THEN
      SELECT * INTO v_original
        FROM awcms_hr_payroll_runs o
       WHERE o.tenant_id = NEW.tenant_id
         AND o.id = COALESCE(NEW.reverses_run_id, NEW.corrects_run_id)
         FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs: the original run was not found (Issue #957)'
          USING ERRCODE = '23503';
      END IF;
    END IF;

    -- Exclusive: it numbers the run and waits for a period that is being locked.
    PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

    SELECT p.status, p.starts_on INTO v_period_status, v_period_starts_on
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

    IF v_original.id IS NOT NULL THEN
      SELECT p.starts_on INTO v_original_starts_on
        FROM awcms_hr_payroll_periods p
       WHERE p.tenant_id = v_original.tenant_id AND p.id = v_original.period_id;

      IF NEW.currency_code <> v_original.currency_code
         OR v_period_starts_on < v_original_starts_on THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs: a correction has the currency of the original and is not dated before it (Issue #957)'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    IF NEW.kind = 'reversal' AND NEW.reverses_run_id IS NOT NULL THEN
      IF v_original.kind = 'reversal'
         OR v_original.status NOT IN ('finalized', 'paid') THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: only a finalized or paid run is reversed, and never a reversal (Issue #957)', v_original.id
          USING ERRCODE = '55000';
      END IF;

      IF v_original.paid_by IS NOT NULL
         AND awcms_hr_payroll_same_person(
               NEW.tenant_id, v_actor, v_original.paid_by) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: the person who paid a run cannot ask for its reversal (Issue #957)', v_original.id
          USING ERRCODE = '55000';
      END IF;

      IF awcms_hr_payroll_run_pays(NEW.tenant_id, v_original.id, v_actor) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: the run pays the person who acts (Issue #957)', v_original.id
          USING ERRCODE = '55000';
      END IF;

      NEW.corrects_run_id := COALESCE(v_original.corrects_run_id, v_original.id);
      NEW.reverses_paid_by := v_original.paid_by;
    ELSIF NEW.corrects_run_id IS NOT NULL THEN
      IF v_original.status <> 'reversed' OR v_original.paid_by IS NULL
         OR v_original.corrects_run_id IS NOT NULL THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: a replacement names the first run of the chain, paid and reversed (Issue #957)', v_original.id
          USING ERRCODE = '55000';
      END IF;

      -- In parentheses: PL/pgSQL would end the condition at the THEN of the CASE.
      IF NEW.kind <> (CASE WHEN NEW.period_id = v_original.period_id
                           THEN v_original.kind ELSE 'off_cycle' END) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: a replacement has the kind of the original, or off_cycle in a later period (Issue #957)', v_original.id
          USING ERRCODE = '23514';
      END IF;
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
          OR (OLD.status = 'finalized' AND NEW.status = 'paid'
              AND OLD.kind <> 'reversal')
          OR (OLD.status IN ('finalized', 'paid') AND NEW.status = 'reversed')) THEN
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

  -- Reversed by its finalized reversal (`awcms_hr_payroll_runs_reverse`), or not at all.
  IF NEW.status = 'reversed' THEN
    SELECT v.created_by INTO NEW.reversed_by
      FROM awcms_hr_payroll_runs v
     WHERE v.tenant_id = NEW.tenant_id AND v.reverses_run_id = OLD.id
       AND v.status = 'finalized';

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: a run is reversed by a finalized reversal only (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.reversed_at := clock_timestamp();
    RETURN NEW;
  END IF;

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

  IF OLD.kind = 'reversal' THEN
    PERFORM 1 FROM awcms_hr_payroll_runs o
      WHERE o.tenant_id = NEW.tenant_id AND o.id = OLD.reverses_run_id
        FOR UPDATE;
  END IF;

  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, NEW.status = 'calculated');

  IF awcms_hr_payroll_run_pays(NEW.tenant_id, OLD.id, v_actor)
     OR (OLD.kind = 'reversal'
         AND awcms_hr_payroll_run_pays(NEW.tenant_id, OLD.reverses_run_id, v_actor)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the run pays the person who acts (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF OLD.kind = 'reversal' AND NEW.status IN ('calculated', 'approved')
     AND awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.created_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the person who asked for a reversal cannot calculate or approve it (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF OLD.kind <> 'reversal' AND NEW.status IN ('calculated', 'approved') THEN
    v_problem := awcms_hr_payroll_recovery_problem(NEW.tenant_id, OLD.id);

    IF v_problem IS NOT NULL THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs row %: % (Issue #957)', OLD.id, v_problem
        USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT * INTO v_now FROM awcms_hr_payroll_run_figures(NEW.tenant_id, OLD.id);

  -- c. A calculation: new figures, the next revision, the mode of today.
  IF NEW.status = 'calculated' THEN
    IF v_now.line_count = 0 THEN
      RAISE EXCEPTION 'awcms_hr_payroll_runs row %: the run has no lines (Issue #957)', OLD.id
        USING ERRCODE = '23514';
    END IF;

    IF OLD.kind = 'reversal' THEN
      -- The line guard checked each negation, and an index allows one per line. So the
      -- same number means all of them.
      IF (SELECT count(*) FROM awcms_hr_payroll_run_lines l
           WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.id
             AND l.removed_at IS NULL AND l.reverses_line_id IS NOT NULL)
         <> (SELECT count(*) FROM awcms_hr_payroll_run_lines l
              WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.reverses_run_id
                AND l.removed_at IS NULL) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: a reversal negates every line of the original (Issue #957)', OLD.id
          USING ERRCODE = '23514';
      END IF;

      -- The claim of a person is what they were paid, and there is none without pay.
      IF EXISTS (
        SELECT 1 FROM awcms_hr_payroll_run_lines l
         WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.id
           AND l.removed_at IS NULL
         GROUP BY l.employment_id
        HAVING COALESCE(sum(l.amount) FILTER (
                 WHERE l.element_kind = 'recovery' AND l.reverses_line_id IS NULL), 0)
               <> CASE WHEN OLD.reverses_paid_by IS NULL THEN 0 ELSE
                    COALESCE(sum(CASE l.element_kind
                          WHEN 'earning' THEN l.amount
                          WHEN 'recovery' THEN l.amount
                          WHEN 'deduction' THEN -l.amount
                          WHEN 'withholding' THEN -l.amount
                          ELSE 0
                        END) FILTER (WHERE l.reverses_line_id IS NOT NULL), 0)
                  END
      ) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_runs row %: the claims are not what the original paid (Issue #957)', OLD.id
          USING ERRCODE = '23514';
      END IF;
    ELSIF EXISTS (
      SELECT 1 FROM awcms_hr_payroll_run_lines l
       WHERE l.tenant_id = NEW.tenant_id AND l.run_id = OLD.id
         AND l.removed_at IS NULL
       GROUP BY l.employment_id
      HAVING sum(CASE l.element_kind
                   WHEN 'earning' THEN l.amount
                   WHEN 'recovery' THEN l.amount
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

    IF OLD.kind = 'regular' AND EXISTS (
      SELECT 1
        FROM awcms_hr_payroll_runs r
        JOIN awcms_hr_payroll_run_lines theirs
          ON theirs.tenant_id = r.tenant_id AND theirs.run_id = r.id
        JOIN awcms_hr_payroll_run_lines ours
          ON ours.tenant_id = theirs.tenant_id
         AND ours.employment_id = theirs.employment_id
       WHERE r.tenant_id = NEW.tenant_id AND r.period_id = OLD.period_id
         AND r.kind = 'regular' AND r.status = 'reversed' AND r.paid_by IS NOT NULL
         AND COALESCE(r.corrects_run_id, r.id) IS DISTINCT FROM OLD.corrects_run_id
         AND ours.run_id = OLD.id
         AND ours.removed_at IS NULL AND theirs.removed_at IS NULL
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: an employee was paid for this period by a run that is reversed, so this must be its replacement (Issue #957)', OLD.id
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
    NEW.recovery_total := v_now.recovery_total;
    NEW.claim_total := v_now.claim_total;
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
      v_now.recovery_total, v_now.claim_total,
      v_now.net_total, v_now.totals_digest)
     IS DISTINCT FROM
     (OLD.line_count, OLD.employee_count, OLD.gross_total, OLD.deduction_total,
      OLD.withholding_total, OLD.employer_total, OLD.recovery_total, OLD.claim_total,
      OLD.net_total, OLD.totals_digest) THEN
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

    IF OLD.reverses_paid_by IS NOT NULL
       AND awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.reverses_paid_by) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: the person who paid a run cannot approve its reversal (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF OLD.kind <> 'reversal' AND EXISTS (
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

  IF EXISTS (
    SELECT 1 FROM awcms_hr_payroll_runs v
     WHERE v.tenant_id = NEW.tenant_id AND v.reverses_run_id = OLD.id
       AND v.status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: a reversal of this run is open, so it cannot be paid (Issue #957)', OLD.id
      USING ERRCODE = '55000';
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
  v_other awcms_hr_payroll_run_lines%ROWTYPE;
  v_claim_run awcms_hr_payroll_runs%ROWTYPE;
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
                    NEW.removed_at, NEW.removed_by, NEW.recovery_remaining) > 0 THEN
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

  IF v_run.kind = 'reversal'
     AND awcms_hr_payroll_same_person(v_line.tenant_id, v_actor, v_run.created_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: the person who asked for a reversal cannot write its lines (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT p.ends_on INTO v_period_ends_on
      FROM awcms_hr_payroll_periods p
     WHERE p.tenant_id = v_run.tenant_id AND p.id = v_run.period_id;

    SELECT * INTO v_emp
      FROM awcms_hr_employments
     WHERE tenant_id = v_line.tenant_id AND id = v_line.employment_id;

    -- A reversal undoes what was paid, whatever became of the employment since.
    IF NOT FOUND
       OR (v_run.kind <> 'reversal'
           AND (v_emp.deleted_at IS NOT NULL
                OR v_emp.hired_on > v_period_ends_on)) THEN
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

  IF v_run.kind = 'reversal' THEN
    IF NEW.reverses_line_id IS NOT NULL THEN
      SELECT * INTO v_other FROM awcms_hr_payroll_run_lines o
       WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.reverses_line_id
         AND o.run_id = v_run.reverses_run_id AND o.removed_at IS NULL;

      IF NOT FOUND
         OR (NEW.employment_id, NEW.element_kind, NEW.element_code, NEW.amount,
             NEW.basis, NEW.worked_minutes, NEW.units, NEW.deduction_type_id,
             NEW.evidence_ref, NEW.compensation_id, NEW.recovers_line_id)
            IS DISTINCT FROM
            (v_other.employment_id, v_other.element_kind, v_other.element_code,
             -v_other.amount, v_other.basis, v_other.worked_minutes, v_other.units,
             v_other.deduction_type_id, v_other.evidence_ref,
             v_other.compensation_id, NULL::uuid) THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_run_lines: this is not the negation of a line of the original (Issue #957)'
          USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.element_kind <> 'recovery' OR NEW.recovers_line_id IS NOT NULL
          OR NEW.compensation_id IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: a reversal holds negations and claims only (Issue #957)'
        USING ERRCODE = '23514';
    END IF;

    NEW.payee_tenant_user_id := v_emp.tenant_user_id;
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF NEW.reverses_line_id IS NOT NULL
     OR (NEW.element_kind = 'recovery' AND NEW.recovers_line_id IS NULL) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: negations and claims belong to a reversal (Issue #957)'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.recovers_line_id IS NOT NULL THEN
    -- One writer at a time takes a part of a claim.
    PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

    SELECT * INTO v_other FROM awcms_hr_payroll_run_lines c
     WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.recovers_line_id
       AND c.element_kind = 'recovery' AND c.recovers_line_id IS NULL
       AND c.reverses_line_id IS NULL AND c.removed_at IS NULL
       AND c.employment_id = NEW.employment_id;

    IF FOUND THEN
      SELECT * INTO v_claim_run FROM awcms_hr_payroll_runs v
       WHERE v.tenant_id = NEW.tenant_id AND v.id = v_other.run_id
         AND v.status = 'finalized' AND v.currency_code = v_run.currency_code;
    END IF;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: this is not a claim on the employee from a finalized reversal in this currency (Issue #957)'
        USING ERRCODE = '23514';
    END IF;

    IF v_run.corrects_run_id IS NOT NULL THEN
      IF v_claim_run.corrects_run_id <> v_run.corrects_run_id THEN
        RAISE EXCEPTION
          'awcms_hr_payroll_run_lines: a replacement sets off the claims of its own chain only (Issue #957)'
          USING ERRCODE = '23514';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM awcms_hr_payroll_recovery_approvals a
       WHERE a.tenant_id = NEW.tenant_id AND a.recovery_line_id = v_other.id
         AND NOT awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, a.approved_by)
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: the netting of this claim is not approved, or by the person who writes this line (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    NEW.recovery_remaining := NEW.amount
      + awcms_hr_payroll_claim_rest(NEW.tenant_id, v_other.id, NULL, NULL);

    IF NEW.recovery_remaining < 0 THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: more than what is open on the claim (Issue #957)'
        USING ERRCODE = '23514';
    END IF;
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
                -- The step belongs to whoever finalized the reversal; `reversed_by`
                -- names the person who asked for it.
                WHEN 'reversed' THEN (
                  SELECT v.finalized_by FROM awcms_hr_payroll_runs v
                   WHERE v.tenant_id = r.tenant_id AND v.reverses_run_id = r.id
                     AND v.status = 'finalized')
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

-- A finalized reversal takes effect: its original becomes `reversed`. The original is
-- already locked by the guard.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_reverse()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF NEW.kind = 'reversal' AND NEW.status = 'finalized'
     AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE awcms_hr_payroll_runs SET status = 'reversed'
     WHERE tenant_id = NEW.tenant_id AND id = NEW.reverses_run_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: the original run was not found (Issue #957)', NEW.id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  RETURN NULL;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_recovery_approvals_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_claim awcms_hr_payroll_run_lines%ROWTYPE;
  v_run awcms_hr_payroll_runs%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_recovery_approvals: an approval is never changed or deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.approved_by IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_recovery_approvals: a stamp is written by the database only (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);
  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

  SELECT * INTO v_claim FROM awcms_hr_payroll_run_lines c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.recovery_line_id
     AND c.element_kind = 'recovery' AND c.recovers_line_id IS NULL
     AND c.reverses_line_id IS NULL AND c.removed_at IS NULL;

  IF FOUND THEN
    SELECT * INTO v_run FROM awcms_hr_payroll_runs v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = v_claim.run_id
       AND v.status = 'finalized';
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_recovery_approvals: this is not a claim of a finalized reversal (Issue #957)'
      USING ERRCODE = '23514';
  END IF;

  IF awcms_hr_payroll_is_payee(NEW.tenant_id, v_actor, v_claim.employment_id)
     OR (v_claim.payee_tenant_user_id IS NOT NULL
         AND awcms_hr_payroll_same_person(
               NEW.tenant_id, v_actor, v_claim.payee_tenant_user_id)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_recovery_approvals: the claim is on the person who acts (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, v_run.created_by)
     OR awcms_hr_payroll_run_prepared_by(
          NEW.tenant_id, v_run.id, v_run.calculated_by, v_actor) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_recovery_approvals: the person who asked for the reversal or prepared it cannot approve the netting (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  NEW.approved_by := v_actor;
  NEW.approved_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_runs_reverse
  AFTER UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_reverse();
CREATE TRIGGER awcms_hr_payroll_recovery_approvals_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_recovery_approvals
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_recovery_approvals_guard();
CREATE TRIGGER awcms_hr_payroll_recovery_approvals_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_recovery_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

COMMENT ON TABLE awcms_hr_payroll_recovery_approvals IS
  'payroll-boundary: Issue #957 / ADR-0136 Amendment A1 — RESTRICTED (a row says that a person was overpaid). Who allowed a claim to be netted against later pay, under which clause. No amount. Append-only.';
