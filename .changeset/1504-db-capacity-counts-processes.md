---
"awcms": minor
---

feat(database): the connection-capacity model counts application processes, not only replicas (Issue #1504, ADR-0172 Decision 3.3).

- `capacity-config.ts` reads `APP_PROCESS_COUNT` and sizes the `app` class as `instances x processes x pool_max`; `database:capacity:check` prints `instances x processes x pool_max = connections` per class with a formula legend. A product above `max_connections` or the PgBouncer limits fails the check; a malformed `APP_PROCESS_COUNT` is a failing finding (`app_process_count_invalid`), never read as 1.
- Decision recorded in the capacity runbook (en/id): the per-process `DATABASE_POOL_MAX` default stays 20 (basis in the runbook); the work-class gate sizes stay per process and non-tunable.
- With `APP_PROCESS_COUNT` unset the numbers are identical to before. No schema, API or dependency change.
