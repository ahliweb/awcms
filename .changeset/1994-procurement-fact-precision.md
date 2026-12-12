---
"awcms": patch
---

docs(procurement): record the accepted float64 precision boundary of the `totalCost` approval-workflow fact (the approval-required decision itself stays exact `numeric` in SQL) and pin it with tests in `tests/procurement-validation.test.ts` (#1994). No runtime behaviour changes.
