---
"awcms": minor
---

What a regular payroll run has to be told before it can be calculated (Issue #960, owner decisions of 1 January 2027), behind the switch that keeps payroll off (`sql/1510`, `sql/1511`). `POST /api/v1/hr-payroll/pay-rule-sets` now requires `countsInGross` and `countsInTaxable` for an `earning` set, accepts `ruleBase` (`gross` or `taxable`) for other sets, which is needed before they take a rule other than `fixed`, and accepts `deduction` sets that take the code of a published deduction type. A set with a confirmed retirement takes no new draft and no publication (409 `PAY_RULE_SET_RETIRED`). New: `GET`/`PUT /api/v1/hr-payroll/pay-calculation-settings`, and the two-person dated retirement of a set under `/api/v1/hr-payroll/pay-rule-sets/{id}/retirement` with the new high-risk permission `hr_payroll.rules.retire`, which is not granted to any role and conflicts with approving a run. No regular run is calculated yet.
