---
"awcms": minor
---

Expired report exports are now purged (Issue #1969, finding B-PERF-04). The new `bun run reporting:exports:purge` job deletes each export artifact file and then its `awcms_reporting_export_runs` row once `expires_at` is more than one day past, in bounded batches, for every tenant, skipping a tenant under a legal hold. A file that cannot be removed keeps its row and makes the run `partial`. `sql/191` gives `awcms_worker` `DELETE` on the table behind a RESTRICTIVE per-row floor, and `security:readiness` pins the grant and the policy. Failed runs (NULL `expires_at`) are not touched. Run the job on the host that holds `REPORTING_EXPORT_ROOT_PATH`.
