---
"awcms": patch
---

`runJob` and `acquireAdvisoryLock` now fail closed when the worker connection goes through PgBouncer transaction pooling (Issue #1973). Their session-level advisory lock is unsafe there (duplicate runs or orphaned locks, silently), so the job exits non-zero with a `not_retryable` configuration error and does no database work, and `bun run config:validate` fails for the same configuration.

Upgrade impact: `bun run config:validate` now fails ANY environment with `DATABASE_PGBOUNCER=true` that lacks `WORKER_DATABASE_URL` (including a web-only environment). Three app-role `runJob` jobs (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`) lock on the app connection, so under `DATABASE_PGBOUNCER=true` they refuse too; give those job processes a direct app-role `DATABASE_URL` with `DATABASE_PGBOUNCER` off. Deployments with `DATABASE_PGBOUNCER=true` MUST set `WORKER_DATABASE_URL` to a direct PostgreSQL URL (not PgBouncer) before upgrading, otherwise every scheduled job refuses to run. The web role may keep using PgBouncer. Detection: with `WORKER_DATABASE_URL` set, only a URL on port 6432 or a `pgbouncer*` host is treated as pooled; without it, the worker falls back to `DATABASE_URL` and is refused when `DATABASE_PGBOUNCER=true`.
