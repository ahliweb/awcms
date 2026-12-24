---
"awcms": patch
---

With `DATABASE_PGBOUNCER=true`, a scheduled job that reaches PgBouncer at any address is now refused. `runJob` only recognised port 6432 and `pgbouncer*` hosts; at another address two runs of one job could overlap, or a leftover lock could make later runs skip. Connections with a direct address of their own (`WORKER_DATABASE_URL`, `APP_DIRECT_DATABASE_URL`, the dedicated job roles) are now opened as without PgBouncer: prepared statements on and `statement_timeout` at connect time, which PgBouncer refuses. Remove `statement_timeout` from `ignore_startup_parameters` if you set it. `bun run database:pgbouncer:verify` checks the refusal.
