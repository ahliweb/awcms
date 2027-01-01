-- `hr_payroll` permission catalog seed (Issue #960, ADR-0132; `docs/awcms/hr-payroll.md`
-- section 7.3; owner decision of 1 January 2027).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`.
--
--   * `rules.retire` retires a pay rule set from a date. One holder proposes (and may
--     withdraw), another confirms; a trigger refuses the proposer. HIGH-RISK. Nobody
--     who holds it may approve a run (`sodRules`, section 7.5).
--
-- Nothing here grants a permission to a role, see sql/1150.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'rules', 'retire',
   'Propose, withdraw or confirm the dated retirement of a pay rule set — audited, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
