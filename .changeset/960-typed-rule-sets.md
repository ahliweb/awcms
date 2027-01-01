---
"awcms": minor
---

Pay rule sets are typed (Issue #960, owner decision of 1 January 2027), behind the switch that keeps payroll off: `POST /api/v1/hr-payroll/pay-rule-sets` now requires `elementKind` (`earning`, `withholding` or `employer_contribution`) and `elementCode`, and answers carry both (`null` for a set created before). They never change, and a run line that names a version of the set has to carry them (`sql/1490`). `deduction` was not accepted in this step (see the later changeset), and the element code `base_pay` is reserved. No route calculates a regular run yet; the open decisions are listed in section 7.3 of `docs/awcms/hr-payroll.md`.
