-- `hr_payroll` permission catalog seed for payslips (Issue #961, ADR-0132).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`.
--
--   * `payslips.read` reads the payslips of other people: totals and notes, audited.
--     An employee reads their OWN released payslips through an ownership grant on
--     this permission and needs no role for it.
--   * `payslips.export` takes the totals of a run out, high-risk and audited.
--   * `payslip_notes.create` appends a correction note, never to one's own payslip.
--   * `payslip_acknowledgements.create` lets an employee acknowledge their own
--     released payslip. A write cannot come from an ownership grant, so it is a
--     permission the tenant assigns.
--
-- `awcms_permissions` is a global table. Nothing here grants a permission to a role,
-- see sql/1150. Payroll stays switched off (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'payslips', 'read',
   'Read the payslips of employees: totals and notes (audited)'),
  ('hr_payroll', 'payslips', 'export',
   'Export the payslip totals of a payroll run — audited, high-risk'),
  ('hr_payroll', 'payslip_notes', 'create',
   'Append a correction note to a released payslip, never to your own — audited'),
  ('hr_payroll', 'payslip_acknowledgements', 'create',
   'Acknowledge your own released payslip')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
