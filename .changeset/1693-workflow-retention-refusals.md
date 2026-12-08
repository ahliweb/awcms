---
"awcms": patch
---

docs(workflow): retention decision for `awcms_workflow_instances`, `awcms_workflow_delegations` and `awcms_workflow_task_assignments` (Issue #1693, epic #1397, owner decision of 7 Dec 2026): the 24-month policy of the class "Workflow" is recorded as a reasoned refusal FOR NOW (the central `BOUNDED_BY_DESIGN` list of the table-coverage gate, because the `workflow` module cannot declare it itself; each reason states the tables are not bounded and that nothing is purged), the three tables leave the legacy ledger (83 to 80) and the PII inventory is renumbered. The purge path stays with Issue #1818 (ADR-0185). `tests/workflow-retention-refusals.test.ts` fails when a `DELETE` of one of the tables appears in `src/` or `scripts/`. No schema, API, event or runtime behaviour change; nothing is deleted.
