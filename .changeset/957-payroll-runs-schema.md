---
"awcms": minor
---

`hr_payroll` gets the tables of a payroll run (Issue #957). Still switched off (Issue #1449).

- Runs, their lines and an event log. The database enforces who may calculate, approve, finalize and pay (ADR-0136), that nobody moves a run that pays them, that an approval counts for one calculation only, and that the lines are frozen from the approval on. No route writes a run yet.
- Deduction types with the legal ground the tenant wrote. One person drafts, another publishes. None is shipped.
- New permissions `runs.read`, `run_lines.read` and `deduction_types.read`, `.create`, `.publish`, granted to no role. The pay of each employee has its own permission, apart from the totals of a run.
- A caller confined to an office or another business scope is refused on compensation, runs and lines.
- A period that any run refers to cannot be voided.
