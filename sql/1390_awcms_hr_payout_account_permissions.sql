-- `hr_payroll` permission catalog seed for payout accounts (Issue #959,
-- ADR-0137, ADR-0141).
--
-- Verbatim match to `src/modules/hr-payroll/module.ts`'s `permissions` array.
--
--   * `payout_accounts.read` shows an account with its number masked.
--   * `payout_accounts.update` adds an account (a proposal, in force for nobody),
--     retires one, and moves stored accounts to a new key.
--   * `payout_accounts.approve` puts an account somebody else added in force.
--     HIGH-RISK. The person who added it and the person who is paid are refused by
--     a trigger as well (finding PS-12). ADR-0137 named read, update and reveal;
--     its implementation note of Issue #959 adds this one.
--   * `payout_accounts.reveal` shows ONE number in clear. HIGH-RISK. No other
--     permission implies it.
--
-- `awcms_permissions` is a global table (no tenant_id / no RLS). Idempotent via
-- ON CONFLICT DO NOTHING. Nothing here grants a permission to a role. A tenant
-- created later picks the catalog up through its owner role; an existing tenant
-- gets it from `bun run identity-access:permissions:backfill` (sql/170 explains
-- both). Neither makes payroll usable: every guard of this module answers 403
-- until the deployment records an approved DPIA addendum (Issue #1449).
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('hr_payroll', 'payout_accounts', 'read',
   'Read payout accounts with the account number masked'),
  ('hr_payroll', 'payout_accounts', 'update',
   'Add or retire the payout account of an employment, never of your own, and move stored accounts to a new key'),
  ('hr_payroll', 'payout_accounts', 'approve',
   'Approve a payout account somebody else added; nobody approves their own account — audited, high-risk'),
  ('hr_payroll', 'payout_accounts', 'reveal',
   'Reveal one payout account number in clear — audited, high-risk')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
