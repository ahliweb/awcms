---
"awcms": patch
---

hardening(site-search): the server-rendered public search pages `GET /search` and `GET /blog/{tenantCode}/search` apply the per-IP search limit before any database work, from the same `SITE_SEARCH_RATE_LIMIT_MAX` and `SITE_SEARCH_RATE_LIMIT_WINDOW_SEC` settings as `GET /api/v1/site-search/query`, in a bucket of their own. A refused request answers `429` with `Retry-After` and `Cache-Control: no-store`. The blog search page now normalises its term like the site-search page (control characters removed, whitespace collapsed) and does not search for a term longer than 128 characters; it renders "The search term is too long." instead. The guard lives in `src/lib/security/public-search-guard.ts`, and a test pins every public search route under `src/pages` to a limiter.
