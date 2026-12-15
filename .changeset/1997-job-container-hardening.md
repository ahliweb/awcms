---
"awcms": patch
---

security(ops): job containers run hardened (Issue #1997). `ops/run-job.sh` starts every job with `--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 512m --cpus 1 --user 1000:1000` (the image checksum probe too), overridable on the host with `JOB_MEMORY`, `JOB_CPUS`, `JOB_USER` and per job with `JOB_MEMORY_<JOB>` / `JOB_CPUS_<JOB>`; a malformed value or a root user refuses the run, and an exit 137 before the time limit is logged as a probable out-of-memory kill. Upgrade impact: the data directory (`AWCMS_JOBS_DATA_DIR`) must be writable by the job user, so run `chown -R 1000:1000` on it (or set `JOB_USER`) BEFORE installing the new `run-job.sh`; `data-lifecycle:archive-purge` and `reporting:exports:dispatch` are refused with the exact command otherwise. A job that needs more than 512 MB must get `JOB_MEMORY_<JOB>`. A distroless jobs stage was evaluated and deferred (see `docs/awcms/deploy-coolify.md`).
