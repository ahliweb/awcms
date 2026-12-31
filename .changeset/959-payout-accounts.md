---
"awcms": minor
---

Payroll can store the bank or wallet account a person is paid to (#959, ADR-0137). It stays
switched off with the rest of payroll, no role gets a permission, and no run or payment
uses an account yet.

- The database holds the encrypted number, a keyed hash and a mask. Two people put an
  account in force, never the person it pays. Removal is a stamp; no row is deleted.
- One number can be revealed at a time, with its own permission, an enrolled factor, a fresh
  step-up, a reason and an audit row. One login can reveal 10 in an hour.
- New variables `HR_PAYOUT_ENCRYPTION_KEYS` and `HR_PAYOUT_HASH_KEYS`, needed only where
  payroll is switched on. Without them nothing is stored or revealed (503).
- `POST /api/v1/hr-payroll/payout-accounts/rekey` moves the rows of one tenant to a new key.
  `security:readiness` counts what is left over all tenants.
