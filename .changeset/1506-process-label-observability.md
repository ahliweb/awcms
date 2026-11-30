---
"awcms": minor
---

feat(observability): process label on logs and metric series, and a health response that does not hide a dead sibling (Issue #1506, ADR-0172 Decision 3.5).

- Above `APP_PROCESS_COUNT=1` only: each worker carries a stable slot number (`APP_WORKER_ID`); its log lines gain `workerId` and `processRole`, and every metric series it records gains a `workerId` label (injected centrally; a caller cannot override it).
- The primary broadcasts a status snapshot over the cluster IPC channel; `GET /api/v1/health` returns `status: "degraded"` and a `processes` object while a sibling is not up (and before the worker has been told, fail closed). HTTP status stays 200 (liveness). OpenAPI updated additively.
- Verified and documented: no metrics adapter is registered anywhere and no scrape route exists, so the smallest correct option is labelling, not aggregation. At the default count nothing changes.
