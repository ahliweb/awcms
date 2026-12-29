---
"awcms": minor
---

`hr_payroll` gets effective-dated pay rule sets and versions, and the engine that reads them (Issue #958, first part). Payroll stays switched off (Issue #1449).

- New tables `awcms_hr_pay_rule_sets` and `awcms_hr_pay_rule_versions`. A version is drafted by one person, published by another and never changed afterwards. The application may only read them: no route writes a rule yet.
- A pure engine selects the version in force for a due date, a work period or a contribution month, and computes one amount (`fixed`, `percent`, `progressive_bracket`, `lookup`) with exact decimals. It stops when no version is in force and when the rules change inside a period.
- No rate, ceiling, category or regulation is shipped. The employer writes, checks and publishes every rule and stays responsible for it.
