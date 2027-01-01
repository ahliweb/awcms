-- `hr_payroll`: `runs.calculate` now also calculates a regular run (Issue #960), so the
-- text of the permission of `sql/1460` says so. Nothing is granted to a role.
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`.
UPDATE awcms_permissions
   SET description = 'Calculate a draft or calculated regular payroll run, or the reversal of a run that somebody else requested — audited, high-risk'
 WHERE module_key = 'hr_payroll' AND activity_code = 'runs' AND action = 'calculate';
