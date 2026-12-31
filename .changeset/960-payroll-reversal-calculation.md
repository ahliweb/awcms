---
"awcms": minor
---

Payroll runs, second slice (Issue #960), behind the switch that keeps payroll off: `POST /api/v1/hr-payroll/runs/{id}/calculate` calculates a draft reversal. The database writes the negation of every line of the original and, when the original was paid, one claim per employee over what they received. It takes no body, applies no rate or rule, and is refused for the person who asked for the reversal and for a person the run pays. A regular or off-cycle run is still not calculated.

`sql/1460` adds the permission `hr_payroll.runs.calculate`, granted to no role, and lets the application insert run lines.
