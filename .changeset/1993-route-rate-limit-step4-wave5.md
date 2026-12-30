---
"awcms": minor
---

The comment moderation, office and profile routes now run on the tenant route factory, so the default per-principal rate limit applies to their writes (ADR-0193 step 4, wave 5). Permission checks, idempotency, audit rows, soft delete and responses are unchanged, except that an invalid body or query value is answered after the permission check (the `moderate` and `bulk-moderate` routes still answer their input refusals first). A machine credential that sends a refused input to one of those two now gets `403` instead of `400` or `413`.
