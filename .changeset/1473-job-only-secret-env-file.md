---
"awcms": patch
---

ops(jobs, social_publishing): job-only secret file for `social-publishing:token-exchange` (refs #1473; owner decision of 2026-12-01). The web container may not hold `SOCIAL_META_APP_SECRET` / `_NEXT` or `SOCIAL_TOKEN_DATABASE_URL` (config:validate refuses them) and the runner copied job secrets from that container, so the dedicated-role job could never receive them.

- `ops/run-job.sh` (generated from the new `JOB_SECRET_FILE` in `scripts/jobs-env-allowlist.ts`, dedicated-role jobs only) reads `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/<job-target>.env` for that one job and nothing else. It refuses the run when the file is missing or a symlink, looser than 0600, not owned by the runner's user, malformed, carries a variable outside the job's list, carries `DATABASE_URL`/`WORKER_DATABASE_URL`/`SETUP_DATABASE_URL`, repeats a name, or lacks a value for `SOCIAL_TOKEN_DATABASE_URL`. Values go into the runner's 0600 env file for `--env-file`; they are never echoed, logged or put on a command line.
- The three variables are no longer in `ops/awcms-jobs.env-scoped` (regenerated, new fingerprint): redeploy `run-job.sh` and both env files together, and create the job secret file before the next run. Every other job is unchanged.
- `tests/jobs-runner-secret-file.test.ts` runs the real runner against a fake `docker` (missing file, 0644/0640/0700, foreign owner, symlink, foreign variable, shared logins, missing/blank required, malformed/CRLF/repeated lines all refused; the valid case forwards values and prints none); the generator gate fails when a listed job is not dedicated-role.
