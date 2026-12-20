---
"awcms": minor
---

api(theming): the default route rate limit reaches 6 more hand-rolled write routes, step 4 wave 3c of ADR-0193 (Issue #1993). Theme draft save, publish, retire, rollback, preview and validate move onto `defineTenantRoute` with the same permission, idempotency, audit, cache purge and response behavior. They carry the default per-principal `write` limit and declare `429`; the five stateful writes refuse machine credentials at the access guard. The body size answer now comes after the permission answer, as in earlier waves. Nothing is refused by the limiter in the default `report` mode.
