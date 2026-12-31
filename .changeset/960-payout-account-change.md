---
"awcms": patch
---

Payroll runs (Issue #960, finding PS-12), behind the switch that keeps payroll off: finalize and pay answer `409 RUN_PAYOUT_ACCOUNT_CHANGED` when a payout account of an employee the run pays was put in force, or one in force was retired, after the run was approved. Only if no money was sent: cancel an approved run or reverse a finalized one, then calculate and approve a new run. How to record a payment already made is an open question before payroll is switched on. A reversal is never refused for this. `sql/1470` holds the rule in the database.
