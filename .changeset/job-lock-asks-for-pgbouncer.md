---
"awcms": patch
---

With `DATABASE_PGBOUNCER=true`, a scheduled job that takes a lock is now refused when PgBouncer listens at any address, not only on port 6432 or a `pgbouncer*` host. At another address two runs of one job could overlap, or a leftover lock could make every later run skip. A PgBouncer in session mode is refused too: point `WORKER_DATABASE_URL` and the other job URLs directly at PostgreSQL. Do not name `statement_timeout` in `ignore_startup_parameters` or `track_extra_parameters`; `bun run database:pgbouncer:verify` checks that.
