-- The calculation of a reversal run (Issue #960, ADR-0136 Amendment A1).
--
-- sql/1154 already holds the rules: a reversal holds the exact negation of every line of
-- the original and one claim per employee who was paid, its requester neither writes a
-- line nor calculates it, and nobody it pays takes a step. This file adds the permission
-- of the route and the one right it needs. No table, trigger or function changes here.
-- Calculating a regular or off-cycle run is not part of it: no rule maps to a line yet.
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`. Nothing here grants a permission
-- to a role, see sql/1150. Payroll stays switched off (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'runs', 'calculate',
   'Calculate the draft reversal of a payroll run that somebody else requested — audited, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- sql/1153 took every write from `awcms_app` until a route needs it. A calculation writes
-- lines. The right is for the whole table, so it is wider than the route: the application
-- role may now also insert lines into a draft or calculated regular or off-cycle run, which
-- no route does. `awcms_hr_payroll_run_lines_guard` holds what a line may be, and SQL as
-- `awcms_app` still chooses the actor it names. No UPDATE: no route
-- removes a line yet. No DELETE and no TRUNCATE, and the worker gets nothing.
GRANT INSERT ON awcms_hr_payroll_run_lines TO awcms_app;
