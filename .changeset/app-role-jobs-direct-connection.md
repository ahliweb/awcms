---
"awcms": patch
---

The three app-role `runJob` jobs (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`) can now run on a deployment whose web role goes through PgBouncer (Issue #2102, follow-up to #1973). Set `APP_DIRECT_DATABASE_URL` to a DIRECT PostgreSQL URL for the same `awcms_app` login; with `DATABASE_PGBOUNCER=true` these jobs open a separate direct pool on it, so their session-level advisory lock is safe. It is a job-scoped credential: `ops/run-job.sh` hands it only to these three jobs (`ops/awcms-jobs.env-scoped` regenerated), no other job receives it, and it is never logged.

Upgrade impact: with `DATABASE_PGBOUNCER=true`, `bun run config:validate` now also fails when `APP_DIRECT_DATABASE_URL` is missing, blank or points at a PgBouncer endpoint (port 6432 or a `pgbouncer*` host), and the three jobs stay refused (`not_retryable`, fail closed) until it is set. Deployments without `DATABASE_PGBOUNCER=true` are unaffected and the variable is ignored. Install the regenerated `ops/awcms-jobs.env-global`, `ops/awcms-jobs.env-scoped` and `ops/run-job.sh` together with the new jobs image.
