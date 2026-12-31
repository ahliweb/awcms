---
"awcms": minor
---

Payroll runs, first slice of the lifecycle (Issue #960), as API routes behind the switch that keeps payroll off. A draft is created and cancelled, a calculated run is approved, finalized and recorded as paid by the people the segregation mode allows, a finalized or paid run is reversed, and a period is locked for good. A reversal is not cancelled by a person the original run pays or by the person who paid it, and whoever cancelled a reversal of a run does not record its payment. Approving, finalizing, paying and reversing need an enrolled factor and a recent step-up; locking a period needs a recent step-up from a person who has a factor. Answers, audit rows and events carry no amount. Nothing calculates a run yet, so outside the tests a run ends as a draft or is cancelled.

`sql/1400` adds seven permissions, granted to no role, and lets the application write runs and their events. The declared separation rule for the segregation mode named `runs.finalize`, a permission that never existed; it now names `runs.finalise`.
