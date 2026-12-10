---
"awcms": minor
---

feat(omes_control): re-vendor the widened OMES `health_resources` operation (Refs #1631, `ahliweb/omes#404`, producer commit `89e02e85`). `deployment.request`, `operation-request`, `job-status.response`, `worker-poll.response`, `worker-result.request`, the `deployment.*` events and the new `health-resources.snapshot` schema are pinned again (`PIN.json`, `DECLARED_CONTRACT`). `OMES_OPERATION_CODES` accepts `health_resources` as a read-only operation guarded by `deployments.read`, and `POST /api/v1/omes/operations` (OpenAPI) lists it; an unknown operation is still refused. `worker-enrollment.request` and the request-signature headers contract are intentionally NOT re-vendored here (open ADR-0177 decision). No migration.
