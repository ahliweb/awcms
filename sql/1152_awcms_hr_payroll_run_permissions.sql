-- `hr_payroll` permission catalog seed, second slice (Issue #957, ADR-0132).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`. Only the permissions whose
-- routes exist are here: creating, calculating, approving, finalizing, paying and
-- cancelling a run arrive with Issue #960.
--
--   * `runs.read` shows a run: its state, its counts and its totals, no person.
--   * `run_lines.read` shows the lines: what each employee is paid (finding PS-06).
--     It is its own permission, so a person who follows the state of a run does not
--     read everybody's pay.
--   * `deduction_types.create` drafts a type; `deduction_types.publish` puts it into
--     force or withdraws it. A trigger refuses the same person for both.
--
-- `awcms_permissions` is a global table. Nothing here grants a permission to a role,
-- see sql/1150. Payroll stays switched off (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'deduction_types', 'read',
   'Read the deduction types with their legal ground'),
  ('hr_payroll', 'deduction_types', 'create',
   'Draft a deduction type with its legal ground and evidence'),
  ('hr_payroll', 'deduction_types', 'publish',
   'Publish a deduction type somebody else drafted, or withdraw one'),
  ('hr_payroll', 'runs', 'read',
   'Read payroll runs: state, counts and totals, no person (audited)'),
  ('hr_payroll', 'run_lines', 'read',
   'Read the lines of a payroll run: the pay of each employee (audited)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
