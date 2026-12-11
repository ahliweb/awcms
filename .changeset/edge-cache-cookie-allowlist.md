---
"awcms": patch
---

perf(edge-cache): the edge cache bypass for `awcms_*` cookies now excepts exactly two named cookies, `awcms_locale` and `awcms_visitor_key`, in both `hasIdentityCookie` (`src/lib/edge-cache/cacheability.ts`) and the Varnish rule in `infra/varnish/default.vcl`. Neither carries identity, and the only response that reads the locale cookie, the locale-selection redirect, stays `private, no-store`. Readers on a host shared with the admin or the analytics beacon no longer skip the cache. Every other `awcms_` cookie still bypasses. ADR-0042 §2 (en/id) is updated and a contract test pins the TypeScript guard to the VCL rule. Issue #1982.
