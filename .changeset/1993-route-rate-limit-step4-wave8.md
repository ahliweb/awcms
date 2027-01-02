---
"awcms": minor
---

The tenant domain, module sync, media enforcement, media upload session, form draft and domain event consumer and replay routes now apply the default per-principal rate limit to their writes (ADR-0193 step 4, wave 8). Permission checks, idempotency, audit rows, soft delete and success responses are unchanged. On the routes that moved onto the route factory, an invalid body or query, a body that is too large, and a module registry that fails validation are now answered after the session and permission checks.
