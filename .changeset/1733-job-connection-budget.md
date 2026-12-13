---
"awcms": patch
---

fix(ops, database): bound the connections the scheduled jobs can hold (Refs #1733).

- `ops/run-job.sh` writes `AWCMS_JOB_POOL_MAX` (default 3, floor 2, host override) into each job container; `resolvePoolMaxForKind` returns `min(configured pool, cap)`. The web server never receives it, so its pool is unchanged. Previously every job inherited the web `DATABASE_POOL_MAX` (20), so 24 jobs in one minute could claim 480 connections against `max_connections = 100`.
- Eight jobs shifted to other minutes of the same cadence (no job runs more or less often); the worst minute drops from 24 to 16 jobs.
- `jobs:crontab:generate` / `jobs:crontab:check` fail when worst minute x cap exceeds the budget of 60 connections.
- The `migrations_applied` health signal names the first five pending migration files and the remedy; `deploy-coolify` documents the schema-drift procedure.

Operator action: install the new `run-job.sh` and crontab on the host; run the pending migrations (`sql/169`, `172`, `174` and everything after the last applied file).
