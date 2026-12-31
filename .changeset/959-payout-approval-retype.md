---
"awcms": minor
---

Approving a payout account now asks for the account number again (#959, owner decision of
31 December 2026). Payroll stays switched off.

- `POST /api/v1/hr-payroll/payout-accounts/{id}/approve` requires a body with
  `accountNumber`. A number that does not match is `409 PAYOUT_ACCOUNT_NUMBER_MISMATCH`,
  audited without the number. One login gets 5 wrong numbers in an hour, then `429`.
- An account that another employee has stays allowed. The approval is first answered
  `409 PAYOUT_ACCOUNT_SHARED_UNCONFIRMED` and goes through with
  `acknowledgeSharedAccount: true`.
- The approval needs the payout account keys (`503` without them).
- A person who has revealed an account number, under any login, may not approve
  it (`403 PAYOUT_ACCOUNT_REVEALED_BY_APPROVER`).
- An approval is refused (`403 PAYOUT_ACCOUNT_NOT_INDEPENDENT`) when the
  proposer or the approver is, or was, paid to the number and the account is for
  another employee.
