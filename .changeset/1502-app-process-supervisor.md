---
"awcms": minor
---

feat(runtime): opt-in in-image process supervisor behind `APP_PROCESS_COUNT` (default 1; Issue #1502, ADR-0172).

- New `APP_PROCESS_COUNT` (positive decimal integer, hard maximum the node's vCPU count). Unset or 1 is today's boot exactly: `src/lib/server/app-supervisor.ts` and `node:cluster` are never loaded (pinned by a test with a spy loader and a source check). An invalid or above-cap value is refused by `config:validate` and by the boot itself (it throws; it never falls back to 1).
- Above 1 the primary forks that many workers on the one port (`node:cluster`, part of the Bun runtime; no dependency). The primary serves nothing, opens no pool and runs no job. A dying worker is restarted under a budget (5 deaths in 60 s); a spent budget exits non-zero. `SIGTERM`/`SIGINT` stop restarts and ask the workers to exit.
- Does NOT ship enabled and no deployment may set it above 1 yet: ADR-0172 gates that on the rate-limit, connection-budget, graceful-shutdown and observability issues and on the measurement plan. Docs: `.env.example`, env reference and deployment profiles (en/id).
