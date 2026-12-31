-- The payroll run lifecycle, first slice (Issue #960, ADR-0132, ADR-0136).
--
-- sql/1151, sql/1153 and sql/1154 already hold the rules of a run: the steps, the
-- segregation of duties, the binding of an approval to one calculation, the reversal. This
-- file adds the permissions of the routes, the rights those routes need, and two rules
-- about who may cancel and pay that become reachable once a route can cancel. No table
-- changes here.
--
-- ## Permissions
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`. The spelling `finalise` is the
-- action name this repository already has. `awcms_permissions` is a global table. Nothing
-- here grants a permission to a role, see sql/1150. `runs.calculate` is not here: no route
-- calculates a run yet. Payroll stays switched off (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'periods', 'lock',
   'Lock a payroll period for good once it has ended and its runs are closed — audited as critical, high-risk'),
  ('hr_payroll', 'runs', 'create',
   'Create an empty draft payroll run in an open period'),
  ('hr_payroll', 'runs', 'cancel',
   'Cancel a payroll run that is not finalized, with a reason code — audited, high-risk'),
  ('hr_payroll', 'runs', 'approve',
   'Approve a calculated payroll run that somebody else prepared — audited, high-risk'),
  ('hr_payroll', 'runs', 'finalise',
   'Finalize an approved payroll run or reversal — audited, high-risk'),
  ('hr_payroll', 'runs', 'pay',
   'Record that a finalized payroll run was paid; no money is moved — audited, high-risk'),
  ('hr_payroll', 'runs', 'reverse',
   'Request the reversal of a finalized or paid payroll run — audited as critical, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- ## Rights
--
-- sql/1153 took every write from `awcms_app` until a route needs it.
--
--   * runs: INSERT creates a draft or a reversal, UPDATE takes a step. The right is for the
--     whole table; `awcms_hr_payroll_runs_guard` holds the columns. It refuses a figure, a
--     number or a stamp that was sent, and every step that is not in the state machine.
--   * run_events: the trigger of a run writes the event with the rights of the caller, so
--     the caller needs INSERT. `awcms_hr_payroll_run_events_guard` refuses an event that
--     does not repeat its run.
--
-- Lines and netting approvals stay read-only: the calculation and the netting are later
-- slices of Issue #960. There is no DELETE and no TRUNCATE, and the worker gets nothing.
GRANT INSERT, UPDATE ON awcms_hr_payroll_runs TO awcms_app;
GRANT INSERT ON awcms_hr_payroll_run_events TO awcms_app;

-- ## Who may cancel a reversal, and pay after one was canceled
--
-- Until sql/1400 nothing could cancel a run. A reversal takes money back from the people
-- the original run pays, so canceling it keeps them paid:
--
--   * a person the original run pays does not cancel its reversal;
--   * the person who paid the original run (`reverses_paid_by`) does not cancel it either;
--   * whoever canceled a reversal of a run does not record the payment of that run. The
--     canceled reversal keeps who canceled it in `cancelled_by`.
--
-- A second trigger, so that `awcms_hr_payroll_runs_guard` of sql/1154 stays as it was
-- reviewed. BEFORE triggers fire in name order, so the guard has already accepted the step
-- and stamped `cancelled_by` or `paid_by` when this one reads them.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_runs_people_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'cancelled' AND OLD.kind = 'reversal' THEN
    IF awcms_hr_payroll_run_pays(NEW.tenant_id, OLD.reverses_run_id, NEW.cancelled_by) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: a person the original run pays does not cancel its reversal (Issue #960)', OLD.id
        USING ERRCODE = '55000';
    END IF;
    IF OLD.reverses_paid_by IS NOT NULL
       AND awcms_hr_payroll_same_person(NEW.tenant_id, NEW.cancelled_by, OLD.reverses_paid_by) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_runs row %: the person who paid the original run does not cancel its reversal (Issue #960)', OLD.id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.status = 'paid' AND EXISTS (
    SELECT 1 FROM awcms_hr_payroll_runs v
     WHERE v.tenant_id = NEW.tenant_id AND v.reverses_run_id = OLD.id
       AND v.status = 'cancelled'
       AND awcms_hr_payroll_same_person(NEW.tenant_id, NEW.paid_by, v.cancelled_by)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_runs row %: the person who canceled a reversal of this run does not record its payment (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_runs_people_guard
  BEFORE UPDATE ON awcms_hr_payroll_runs
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_runs_people_guard();
