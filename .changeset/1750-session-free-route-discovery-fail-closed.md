---
"awcms": patch
---

hardening(api): the session-free derivation fails closed on route discovery (Issue #1750, LOW-3 of the #1621 audit). `routeTemplates()` and `deriveSessionFreeEndpoints` now THROW when route discovery returns no route (routes moved to another extension or directory) instead of turning the own-route and swallow guards into silent no-ops. Catch-all routes (`[...x]`, `[[...x]]`) under `src/pages/api/v1` are refused by `api:spec:check` and by the generator, because the route model maps every bracket to one segment; there is none today. Lifting the refusal requires an ADR that models catch-alls.
