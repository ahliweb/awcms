---
"awcms": patch
---

`hr_payroll`: integration tests for the privacy acceptance of the routes that exist (#1450). They read back
every stored idempotency row, validate the masked compensation receipts against the published contract and
search every table, log line and refusal for a canary salary. No behaviour changes, and payroll stays
switched off. Calculation, payout accounts, run approval and payment, and payslips are not built yet
(#958 to #961), so they are not covered.
