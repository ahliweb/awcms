---
"awcms": patch
---

perf(seo-distribution): a retired `/news/**` URL now resolves the tenant once and runs one tenant transaction instead of two (Issue #1963). Redirect resolution decides the tenant at the top of `resolvePublicRedirect` and both strategies (tenant-authored rules, retired-family rewrite) share that decision and one read of the tenant's domain set, within a single request; nothing is cached across requests. Counted statements for the retired path on a custom domain drop from 10 to 7 and tenant transactions from 2 to 1. Outcomes are unchanged: an exact tenant rule still wins over the rewrite, the rewrite is not gated on the SEO module, a tenant with no canonical host or with the legacy route off gets no redirect, and an unknown Host skips without a transaction.
