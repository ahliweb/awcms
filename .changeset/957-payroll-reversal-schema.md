---
"awcms": minor
---

`hr_payroll` can hold the reversal of a payroll run and the recovery of an overpayment (Issue #957, ADR-0136 Amendment A1). Still switched off (Issue #1449), and no route writes a run yet.

- A reversal negates every line of a finalized or paid run and records what each employee was paid. Whoever asks for it neither paid the original nor calculates or approves the reversal, but may finalize it. A reversal is never marked paid.
- A replacement pays only what the employee has not received yet.
- What is left is netted in later runs after an approval of its own. All deductions of an employee together take at most half of a payment; the rest is carried forward.
- The read of a run and of its lines carries the new fields.
