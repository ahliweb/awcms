---
"awcms": minor
---

The comment moderation, office and profile routes now run on the tenant route factory, so the default per-principal rate limit applies to their writes (ADR-0193 step 4, wave 5). Permission checks, idempotency, audit rows, soft delete and responses are unchanged, except that an invalid body, a body that is too large and an invalid query value are answered after the session and permission checks: a dead session gets `401`, and an allowed caller leaves a decision-log row (the `moderate` and `bulk-moderate` routes still answer their input refusals first). A machine credential that sends a refused input to one of those two now gets `403` (`401` for a revoked one) instead of `400` or `413`.
