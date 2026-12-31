-- The payroll run lifecycle, first slice (Issue #960, ADR-0132, ADR-0136).
--
-- sql/1151, sql/1153 and sql/1154 already hold every rule of a run: the steps, the
-- segregation of duties, the binding of an approval to one calculation, the reversal. This
-- file adds the permissions of the routes and the rights those routes need. No table, no
-- trigger and no rule changes here.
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
