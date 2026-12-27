-- `hr_payroll` permission catalog seed, first slice (Issue #957, ADR-0132,
-- ADR-0136).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`'s `permissions` array.
-- Only the permissions whose routes exist are here; runs, rules, payout accounts
-- and payslips arrive with the issues that add their routes.
--
-- ## Why the powers are split the way they are
--
--   * `compensation.read` shows a person's pay. No other permission implies it.
--   * `compensation.create` proposes a version; it decides nothing.
--   * `compensation.approve` approves or rejects a proposal. HIGH-RISK. The
--     proposer and the person who is paid are refused by a trigger as well.
--   * `periods.read` / `periods.create` handle the calendar: dates, no person and
--     no amount. `create` also voids a mistyped open period. Locking a period is its
--     own permission and comes with its route.
--   * `sod_policy.read` / `sod_policy.configure` read and set the segregation
--     mode of the tenant. `configure` is HIGH-RISK and may never be held by a
--     person who calculates, approves, finalizes or pays (ADR-0136).
--
-- `awcms_permissions` is a global table (no tenant_id / no RLS). Idempotent via
-- ON CONFLICT DO NOTHING. Nothing here grants a permission to a role. A tenant
-- created later picks the catalog up through its owner role; an existing tenant
-- gets it from `bun run identity-access:permissions:backfill` (sql/170 explains
-- both). Neither makes payroll usable: every guard of this module answers 403
-- until the deployment records an approved DPIA addendum (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'compensation', 'read',
   'Read the pay of employments (amounts are personal; every read is audited)'),
  ('hr_payroll', 'compensation', 'create',
   'Propose a compensation version for an employment, never for your own'),
  ('hr_payroll', 'compensation', 'approve',
   'Approve or reject a proposed compensation version; the proposer cannot approve and nobody decides their own pay — audited, high-risk'),
  ('hr_payroll', 'periods', 'read',
   'Read payroll periods (dates and status)'),
  ('hr_payroll', 'periods', 'create',
   'Create a payroll period, or void a mistyped one while it is open'),
  ('hr_payroll', 'sod_policy', 'read',
   'Read the payroll segregation-of-duties mode of the tenant'),
  ('hr_payroll', 'sod_policy', 'configure',
   'Change the payroll segregation-of-duties mode of the tenant (strict or relaxed) — audited as critical, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
