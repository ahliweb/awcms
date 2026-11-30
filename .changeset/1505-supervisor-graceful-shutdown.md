---
"awcms": minor
---

feat(runtime): graceful shutdown and bounded restart back-off for the application supervisor (Issue #1505, ADR-0172 Decision 3.4).

- Above `APP_PROCESS_COUNT=1` only: a worker drains on `SIGTERM` (stop accepting, finish in-flight, close the database pools, hard timeout `APP_SHUTDOWN_TIMEOUT_MS`, default 30000, bounds 1000 to 120000; invalid values are refused by `config:validate` and the boot). The one-process boot installs no handler and is unchanged.
- The primary forwards `SIGTERM`, exits 0 only when every worker drained cleanly, `SIGKILL`s stragglers after the timeout plus 5 s, and restarts a dying worker after an exponential back-off (500 ms doubling to 10 s). A spent budget (more than 5 deaths in 60 s) still exits non-zero.
- New `closeDatabaseClients()` in `src/lib/database/client.ts`. Docs: env reference, deployment profiles, `.env.example` (en/id). Still not enabled anywhere; the other ADR-0172 gates remain open.
