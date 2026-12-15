---
"awcms": patch
---

fix(ops): scheduled jobs get a hard time limit, a skip trace and a last-success age (Issue #2002). `ops/run-job.sh` runs the job container under `timeout --signal=TERM --kill-after=30s` with a name, and removes that container if it outlives the TERM; the default limit is twice the job's shortest cron interval (floor 300 s), passed on each generated crontab line as `AWCMS_JOB_INTERVAL_SECONDS`, with `AWCMS_JOB_MAX_SECONDS` as an override. Generated lines use `flock -n -E 111` and append a timestamped `SKIPPED` line to the job's log when the lock is held, so a failing job is no longer indistinguishable from a skipped one. A run that exits 0 stamps `<job>.last-success`, and `ops/synthetic-check.sh` fails a job whose last success is older than three intervals. Install the regenerated `ops/awcms-jobs.crontab`, `run-job.sh` and `synthetic-check.sh` together (see `docs/awcms/deploy-coolify.md`).
