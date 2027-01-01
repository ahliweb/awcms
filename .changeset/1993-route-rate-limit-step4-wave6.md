---
"awcms": minor
---

The workflow routes now run on the tenant route factory, so the default per-principal rate limit applies to their writes (ADR-0193 step 4, wave 6); the two task-decision routes, whose guard reads the task first, charge the same limiter through the shared helper. Delegation create, task reassign and force-decision use the `sensitive_write` class. Permission checks, idempotency, audit rows, soft delete and responses are unchanged, except that on the moved routes an invalid body or query, and a body that is too large, are answered after the session and permission checks.
