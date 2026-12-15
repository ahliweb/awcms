🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](public-get-decision-cost-2026-12-15.id.md)

# Public GET decision cost — measurement for #1963 and #1983

## Metadata

- Version: v1.0.0
- Last updated: 2026-12-15
- Changeset: initial measurement note for A-PERF-02 and C-PERF-05 (docs and tests only; no behavior change, no changeset needed).
- Status: research measurement (stage 1). Not an ADR. The cache decision is NOT taken here; see §5.
- Evidence snapshot: `main` at `e62f59b7` (2026-12-15), PostgreSQL 18.7, least-privilege `awcms_app` role active.
- Tracks: [#1963](https://github.com/ahliweb/awcms/issues/1963) (A-PERF-02) and [#1983](https://github.com/ahliweb/awcms/issues/1983) (C-PERF-05). Review report: [security-performance-review-2026-12-11.md](security-performance-review-2026-12-11.md).

## 1. Question

Both issues ask what a public GET pays, in database work, to decide "this request has no redirect" before the page renders, with the edge cache off (`EDGE_CACHE_MODE=off`, the default), and whether an in-process decision cache is justified.

## 2. Method

Deterministic statement counting, not wall-clock timing. `tests/integration/public-get-decision-cost.integration.test.ts` (new) and the existing `tests/integration/middleware-query-budget.integration.test.ts` wrap the pool with `countPoolQueries` and call `resolvePublicRedirect`, the single call `src/middleware.ts` makes on the public path (`resolvePublicRedirectForRequest` only adds the pure `isRedirectEligiblePath` gate in front). The numbers are asserted exactly, so a change in the cost of every public request fails a test.

Counts are floors: the `BEGIN` and `COMMIT` of each `sql.begin` are real round trips that a Proxy cannot see. Each tenant transaction therefore costs two more round trips than shown.

## 3. Results (statements counted; +2 round trips per tenant transaction)

| Case                                                                   |         Statements | Tenant transactions | What runs                                                                                             |
| ---------------------------------------------------------------------- | -----------------: | ------------------: | ----------------------------------------------------------------------------------------------------- |
| Custom domain, path with no rule (also a random 404 path)              |                  5 |                   1 | host lookup, `SET LOCAL`, SEO module entry, domain set, rule lookup                                   |
| Same, with 40 rules seeded                                             |                  5 |                   1 | cost does not grow with rule count                                                                    |
| Same, with `?cb=1`, `?cb=2`, `?cb=3` appended                          |            5, 5, 5 |                   1 | the query string is not part of the decision; every variant pays in full                              |
| Path with a matching rule (redirect)                                   |                  6 |                   1 | the five plus the second chain lookup; +3 round trips for the hit savepoint                           |
| Unknown `Host` (bot, scanner, raw IP), no default tenant               |                  2 |                   0 | host lookup, setup-state fallback; no transaction, no pool-held tenant work                           |
| No host mapping, default tenant by code (`PUBLIC_DEFAULT_TENANT_CODE`) |                  5 |                   1 | default-tenant lookup replaces the host lookup                                                        |
| Retired `/news/**` path on a custom domain                             | 10 (7 after #2114) |   2 (1 after #2114) | strategy 2 (5), then strategy 1 resolves the same tenant again (5); since #2114 one shared resolution |
| 404 observation write after a 404 response (separate, post-render)     |                  2 |                   1 | `SET LOCAL` and one `INSERT ... ON CONFLICT`; per-IP rate limited                                     |

In round trips, the common case (custom domain, no rule) is 5 + 2 = 7 per eligible GET, held on one pooled connection for the duration of the transaction.

## 4. What the measurement settles and what it does not

Settled:

- The issues' "4-6 queries and a transaction" is accurate for the middleware: 5 statements and one transaction (7 round trips) in the common case, 2 statements and no transaction for an unknown host, 10 statements and two transactions for retired `/news/**` URLs (7 and one since #2114).
- The cost is per request, not per rule, and is independent of the query string, so cache-busting requests and random 404s each pay the full chain.
- The "about 15 queries per article view" in #1983 is not the middleware. The middleware share is the 5 above; the remainder is the blog route's own tenant-by-code resolution and reads, which are outside both issues' middleware scope.
- A path that is not redirect-eligible (assets, `/api`, `/admin`) costs nothing here.

Not settled, and not measurable on one machine:

- The edge-cache hit ratio on a real deployment, which decides how many GETs reach the origin at all. Both issues label the finding "suspected" or "info" for exactly this reason. With the edge cache active the cost applies only to misses.
- Pool saturation at the configured pool size under concurrent load. That needs the load harness (`docs/awcms/load-testing.md`), not a counting test.

## 5. Why stage 2 (a cache) was not implemented

The issues authorize a cache only "if proven", and #1983 asks for an owner decision recorded on the issue. A cache here changes security-relevant behavior, so these points need an owner decision first:

1. **Staleness of tenant status and domain ownership.** The host lookup resolves a tenant only while the tenant and the domain are `active`. A host-to-tenant cache of 30-60 seconds would keep serving a suspended tenant or a removed or transferred domain for that long. The accepted window is a policy choice.
2. **Invalidation does not cross processes.** An in-process cache is invalidated only in the process that handled the write. With more than one origin instance (the documented multi-instance profile), a new redirect rule or a domain change is visible on the other instances only after the TTL. "Invalidate by version" would need a shared version read, which is itself a query per request and so removes most of the saving. The options are TTL-only staleness, or a shared version through the existing Redis when configured.
3. **A "no active rules" short-circuit is not free of consequences.** `src/modules/seo-distribution/presentation/redirect-middleware.ts` documents that the passthrough branch still needs the server-derived host to attribute a 404 observation and that the legacy-blog auto-redirect fires from settings, not from a rule row. Skipping the transaction needs those two inputs cached too.
4. **The saving is bounded.** The largest single saving is dropping the repeated tenant resolution for `/news/**` (10 to about 6) and the transaction for a tenant with no rules; the host lookup itself is the cheapest and most security-sensitive step.

Options and recommendation are in the pull request description for the owner.

## 6. Reproduce

Run with a throwaway PostgreSQL 18.7 and migrations applied:

```
DATABASE_URL=postgres://... bun test tests/integration/middleware-query-budget.integration.test.ts tests/integration/public-get-decision-cost.integration.test.ts
```

## Changelog

- v1.0.0 (2026-12-15): first version.
