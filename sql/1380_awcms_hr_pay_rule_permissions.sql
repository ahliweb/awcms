-- `hr_payroll` permission catalog seed, third slice (Issue #958, ADR-0132,
-- ADR-0201; `docs/awcms/hr-payroll.md` section 7.3).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`.
--
--   * `rules.read` shows the terms a tenant wrote for everybody: no person who is
--     paid and nobody's pay.
--   * `rules.create` creates a set and drafts or edits a version. It puts nothing
--     into force.
--   * `rules.publish` puts a version somebody else drafted into force. HIGH-RISK. A
--     trigger refuses the author and the last editor as well. Nobody who holds it
--     may approve a run (`sodRules`, section 7.5).
--
-- `awcms_permissions` is a global table. Nothing here grants a permission to a role,
-- see sql/1150. Payroll stays switched off (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'rules', 'read',
   'Read the pay rule sets and versions with their terms and citations'),
  ('hr_payroll', 'rules', 'create',
   'Create a pay rule set, and draft or edit a version of one'),
  ('hr_payroll', 'rules', 'publish',
   'Publish a pay rule version somebody else drafted, with a decision on every affected run finalized by then — audited, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
