---
"awcms": minor
---

`hr_payroll`: `POST /api/v1/hr-payroll/runs/{id}/calculate` now also calculates a draft or
calculated regular run (Issue #960, `sql/1530`, `sql/1531`): base pay from the approved
compensation, prorated by calendar days, then the published pay rules. What cannot be
settled becomes a finding, and a run with a finding is not approved. A monthly period has to
be exactly one month, and a regular run is refused at creation for any other. `terminatedOn` is the last working day and is paid. Approval and
finalization of a regular run need the record of its calculation and are refused when the
people, dates, terms, compensation, settings or rules changed since, and approval,
finalization and payment when a person in the run has a processing restriction in force.
New read `GET /api/v1/hr-payroll/runs/{id}/calculation` (`hr_payroll.run_lines.read`, audited).
Payroll stays switched off until the DPIA addendum is recorded. Nothing moves money.
