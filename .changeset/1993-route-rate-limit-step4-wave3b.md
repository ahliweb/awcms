---
"awcms": minor
---

api(news-portal): the default route rate limit reaches 6 more hand-rolled write routes, step 4 wave 3b of ADR-0193 (Issue #1993). Ad placement create, update and delete and homepage section create, update and delete move onto `defineTenantRoute` with the same permission, audit, reference validation, cache purge and response behavior. They carry the default per-principal `write` limit and declare `429`; each refuses machine credentials at the access guard. Input validation, the body size answer and a missing path id now come after the permission answer, as in earlier waves. Nothing is refused by the limiter in the default `report` mode.
