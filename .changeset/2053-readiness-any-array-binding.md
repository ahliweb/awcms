---
"awcms": patch
---

fix(readiness): bind the `= ANY (...)` table-name arrays in `security:readiness` with `db.array(values, "text")` (Issue #2053). Verified against PostgreSQL: Bun 1.3.0 and 1.4.0 fail a plain JS array parameter (`ERR_POSTGRES_SERVER_ERROR`) while `db.array` works on 1.3.0, 1.4.0 and 1.4.5, so the seven real bind sites (3 in `crm-lead-intake-readiness.ts`, 1 in `workflow-retention-readiness.ts`, 3 in `security-readiness.ts`) no longer depend on the Bun version. The other 18 `ANY (${...})` hits are string constants compared with `pg_get_expr` output, not bound parameters. New `tests/readiness-any-array-binding.test.ts` fails on any raw array bound to `ANY` under `scripts/`.
