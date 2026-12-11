---
"awcms": patch
---

perf(theming): `GET /theming/{tenantCode}/tokens.css` now answers every response that falls back to the default theme (unknown code, theming disabled, no active theme) with `Cache-Control: public, max-age=60, s-maxage=60` (no `stale-while-revalidate`) instead of the 300 s plus 600 s revalidation window. Tenants with a published theme keep the longer window, and the three fallback cases stay indistinguishable by header. Issue #1984.
