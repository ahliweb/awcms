---
"awcms": minor
---

api(access): the default route rate limit declares its refusals, step 3 of ADR-0193 (Issue #1993). The 249 operations a route factory can refuse now declare `429 RATE_LIMITED` with `Retry-After` (shared `RateLimited` response), the new shared `RateLimitUnavailable` response (`503 RATE_LIMIT_UNAVAILABLE`, `Retry-After`) is declared on the `costly_write` routes that fail closed, and the committed count of undeclared operations is `0`, so `ROUTE_RATE_LIMIT_MODE=enforce` is no longer refused by `config:validate` or reported critical by `security:readiness` (and the runtime stops clamping it). The list is derived from code and held by the whole-bundle sweep, `api:contract:policy:check` and the factory wiring test. 29 routes are classified `sensitive_write` and 8 `costly_write`; no response changes in the default `report` mode, which stays the default.
