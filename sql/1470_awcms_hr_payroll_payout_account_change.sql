-- A payout account that changed after the approval stops finalize and pay (Issue #960,
-- finding PS-12; owner decision of 2027-01-01). No table, column, right or permission
-- changes here.
--
-- ## What "changed" means
--
-- For an employment the run pays (its live lines net more than zero), a payout account
-- row that
--
--   * was put in force after the run was approved (`approved_at` later than the run's), or
--   * was in force and was retired after the run was approved (`retired_at` later).
--
-- A proposal that nobody approved changes nothing, also when it is withdrawn. A key
-- rotation changes no stamp. Retiring an account and adding the same number again is a
-- change: it is another approval. A reversal moves no money and is never refused.
--
-- A refused run is not edited. An approved run is cancelled; a finalized one is reversed.
-- A new run is then calculated and approved. Only when no money was sent: the system sees an
-- unrecorded transfer as unpaid, and the new run would pay it again.
--
-- ## Concurrency
--
-- The writers of a payout account lock the employment (`sql/1391`) before they stamp
-- `approved_at` or `retired_at`. A run step takes a share lock on the employments of the
-- run first, so it waits for a change that is being written and then sees it, and a change
-- that comes later is stamped later. The approval of the run takes it too: otherwise an
-- account stamped before the approval but committed after it would never count.
--
-- Lock order: the run (and the run it undoes), then the employments, then the tenant lock,
-- as the writer of a compensation takes the employment before the tenant lock.
--
-- A second trigger, so that `awcms_hr_payroll_runs_guard` of sql/1154 stays as it was
-- reviewed. BEFORE triggers fire in name order, and this name sorts BEFORE the guard: the
-- share lock has to be held when the guard stamps `approved_at`.

CREATE OR REPLACE FUNCTION awcms_hr_payroll_lock_run_payees(p_tenant uuid, p_run uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  PERFORM 1
    FROM awcms_hr_employments e
   WHERE e.tenant_id = p_tenant
     AND e.id IN (
       SELECT l.employment_id
         FROM awcms_hr_payroll_run_lines l
        WHERE l.tenant_id = p_tenant AND l.run_id = p_run AND l.removed_at IS NULL
     )
   ORDER BY e.id
     FOR SHARE;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_payout_changed(p_tenant uuid, p_run uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN EXISTS (
    SELECT 1
      FROM awcms_hr_payroll_runs r
      JOIN (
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
      ) paid ON true
      JOIN awcms_hr_payout_accounts a
        ON a.tenant_id = r.tenant_id AND a.employment_id = paid.employment_id
     WHERE r.tenant_id = p_tenant AND r.id = p_run AND r.kind <> 'reversal'
       AND a.approved_at IS NOT NULL
       AND (a.approved_at > r.approved_at OR a.retired_at > r.approved_at)
  );
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_account_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF NEW.status = OLD.status OR OLD.kind = 'reversal'
     OR NEW.status NOT IN ('approved', 'finalized', 'paid') THEN
    RETURN NEW;
  END IF;

  PERFORM awcms_hr_payroll_lock_run_payees(NEW.tenant_id, OLD.id);

  IF NEW.status <> 'approved'
     AND awcms_hr_payroll_run_payout_changed(NEW.tenant_id, OLD.id) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: a payout account changed after the approval (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_runs_account_guard
  BEFORE UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_account_guard();
