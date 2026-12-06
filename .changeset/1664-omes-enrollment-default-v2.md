---
"awcms": minor
---

security(omes_control): new enrollment challenges are pinned to `omes-worker-sig-v2` by default (ADR-0177 option C, #1664 steps 1-3).

- `POST /api/v1/omes/servers/{id}/enrollment-challenges` issues `omes-worker-sig-v2` unless the operator (`omes_control.enrollments.manage`) names another scheme in an optional body `{ "signatureScheme": "omes-worker-sig-v2" | "omes-worker-sig-v1" | "omes-worker-legacy" }`. An unknown value or any other key is a 400 (never coerced to the default); the scheme is part of the idempotency request hash (same key, different scheme = 409); the audit event carries `signatureScheme` and `signatureSchemeSource` (`default` | `operator`); the `201` data returns the pinned `signatureScheme`. The scheme never comes from the worker.
- Behavior change (release note): a challenge issued with no body used to pin `omes-worker-legacy` and now pins `omes-worker-sig-v2`, so a worker that signs the legacy form must be given a challenge issued with `{ "signatureScheme": "omes-worker-legacy" }`. The admin screen `/admin/omes/enrollments` still issues the default. Existing enrollments are not touched (the scheme is immutable per row); the `sql/500` column default stays `omes-worker-legacy` (the meaning of rows that predate it). No migration.
- `omes-worker-legacy` is still accepted: the owner decided (2026-12-06) that its sunset follows the release of the producer's OMES worker, with no date set here (ADR-0177 implementation status). #1664 stays open for the producer-dependent items (re-vendored enrollment contract, refusing legacy for new challenges, end-to-end test with the producer worker).
- OpenAPI (module fragment and bundle), API reference and contract fixtures regenerated; README en/id and ADR-0177 en/id updated.
