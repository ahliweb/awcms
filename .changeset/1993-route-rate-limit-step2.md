---
"awcms": patch
---

security(access): the reason gate and the opt-out ledger of the default route rate limit, step 2 of ADR-0193 (Issue #1993). `api:tenant-route:check` now fails on a `rateLimit: { optOut }` or `{ max, reason }` declaration without a plain-string reason of at least 40 characters, with a deferral word (`TODO`, `temporary`, `legacy`, `later`, `for now`, `placeholder`), or missing from the committed ledger `scripts/lib/route-rate-limit-ledger.ts`; a ledger entry whose route no longer declares it, or declares a different reason, fails too. `defineClientCredentialTenantRoute` accepts an opt-out (no behavior change) and `POST /api/v1/auth/session-handoff/redeem` declares one: it has no authenticated principal to key a budget on and owns a per-source limiter. No runtime behavior change; the 429 contract declarations and classification stay step 3.
