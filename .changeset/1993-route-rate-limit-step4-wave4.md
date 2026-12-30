---
"awcms": minor
---

The SEO admin write routes (defaults, redirect rules, import, URL-change capture, redirect settings and 404 observations) now run on the tenant route factory, so the default per-principal rate limit applies to them (ADR-0193 step 4, wave 4). Permission checks, idempotency, audit rows and responses are unchanged, except that an invalid body, id or query value is answered after the permission check (the redirect lifecycle route still answers its input refusals first). A machine credential that sends a refused body to the lifecycle route now gets `403` instead of `400`.
