---
"awcms": minor
---

`hr_payroll`: payslips and employee self-service (Issue #961), backend only. Finalizing a run
derives one immutable payslip per employment and recording the payment releases them. New
routes: `GET /api/v1/hr-payroll/payslips` (`?mine=true` or `?runId=`), `/payslips/{id}`,
`/payslips/{id}/acknowledge`, `/payslips/export` and `/payslips/{id}/notes`. Migrations
`sql/2000` and `sql/2001` add two tables and four permissions, granted to no role. A run that
was already paid gets no payslip. `payslips.export` needs an enrolled factor and a recent
step-up. Changing the login of an employment that has a payslip, released or not, a first link
included, now needs the conditional step-up (a first link of an employment with attendance or
unsettled commission does too). Payroll stays switched off by default.
