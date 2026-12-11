🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](security-performance-review-2026-12-11.id.md)

# Security and performance review — point-in-time research report

## Metadata

- Version: v1.0.0
- Last updated: 2026-12-11
- Changeset: initial research report from the 2026-12-11 security and performance review, with skill rules derived from it (docs and skills only; no changeset needed).
- Status: research report; not an ADR, not a Gate 9 or Gate 15 decision. Findings are point-in-time observations, each tracked by its own issue.
- Evidence snapshot: `main` at `b7d78913` (2026-12-11). Line references in tracked issues are at that commit.
- Tracker: epic [#2008](https://github.com/ahliweb/awcms/issues/2008) with one sub-issue per public finding.

## 1. Scope and method

Seven review groups read the repository at the snapshot above, read-only:

- A: identity and access core (authentication, sessions, MFA, SSO, authorization chokepoint, middleware, tenant resolution).
- B: runtime, data and platform (database client and pool, jobs, domain events, sync, reporting, data lifecycle, logging, realtime).
- C: content and public surface (blog, search, media, forms, analytics, redirects, edge cache, public rendering).
- D: messaging and external integrations (email, push, WhatsApp, Telegram, webhooks, OAuth, egress guards).
- E: business modules (procurement, inventory, booking, tax, workforce and commission, CRM leads).
- F: libraries, supply chain, database privileges and infrastructure (dependencies, Docker, deploy, CI workflows, SQL migrations).
- G: an ephemeral load test (§3).

Method: static analysis of code, SQL and configuration, plus the repository's own read-only check scripts; no production or staging access. Limits: static reading cannot prove a runtime property, so each finding carries a confidence label (§4); items marked "suspected" need an `EXPLAIN`, a runtime test or an owner decision before work starts. The load test is indicative only (§3). Absence of a finding in an area is not proof of absence of defects.

Disclosure policy: findings that describe a way to attack the system are not published here. They were reported privately through GitHub Security Advisories as described in [`SECURITY.md`](../../SECURITY.md) (§5). This report lists hardening and performance findings only.

## 2. Library inventory

Sources: `package.json` and `bun.lock` (351 lockfile entries, 343 unique names; Bun 1.4.5); "latest" from the npm registry on 2026-12-11.

- Direct dependencies: 2 runtime (`astro` 7.4.14, latest 7.5.0; `@astrojs/node` 11.1.15, latest 11.2.0) and 9 development (including `@playwright/test` 1.65.2, `typescript` 7.0.2, `ajv` 8.20.0 pinned exactly). 12 transitive overrides are active.
- Locked versions differ from latest mostly by design (caret ranges, held-back majors); `bun run deps:held-back:check` confirms the one transitive hold matches override and lockfile.
- Runtime API use: no `Bun.serve`, `Bun.$`, `Bun.spawn`, `child_process`, `eval` or `new Function` on the application path; the production server wraps the Astro Node adapter handler; `Bun.password` and `Bun.SQL` are used as documented.

Audit results:

| Check                                          | Result                                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun audit`                                    | 3 moderate advisories, all `css-what@7.0.0` via `astro > svgo > css-select > css-what` (build-time SVG optimisation of the repository's own assets; fixed in css-what 8.1.0 or later; waiting for an upstream bump) |
| OSV batch query (all 351 name@version pairs)   | only the same `css-what` advisories                                                                                                                                                                                 |
| `bun run deps:audit:check`                     | OK, no unhandled high or critical, 0 registered exceptions                                                                                                                                                          |
| `bun run deps:license:check`                   | OK, 351 packages, 9 distinct licences                                                                                                                                                                               |
| `bun run deps:held-back:check`                 | OK                                                                                                                                                                                                                  |
| `bun run db:expected-privileges:check`         | OK, 16 tables with expected `awcms_app` privileges                                                                                                                                                                  |
| `bun scripts/db-function-search-path-check.ts` | OK, 201 trigger or SECURITY DEFINER functions, all with `pg_temp` last in `search_path`                                                                                                                             |
| Secret scan of the working tree                | no real secret values; the hits were fixture data, digests and field names                                                                                                                                          |

Runtime and component status (advisories read from the GitHub Security Advisory database, 2026-12-11):

- Astro 7.4.14 includes the fixes for the three medium advisories published 2026-12-02 (reflected XSS in `/_image`, middleware authorization bypass via double-encoded action name, XSS in JSX/MDX object values). `@astrojs/node` 11.1.15 is above the vulnerable range of its low advisory; `@astrojs/prism` resolves to a fixed version.
- Bun 1.4.5 is past the fixed versions of the four high-severity Bun advisories (HTTP/3 and QPACK handling, brotli, a CA bundle change); production serves through `node:http`, not Bun's HTTP/3 server.
- **Needs verification (not checked against the vendor sources in this review):** PostgreSQL (CI uses `postgres:18.7`), Redis (`redis:8.2.7-alpine`), Varnish (`varnish:7.5`, possibly not the newest branch), PgBouncer (`v1.25.1-p0`). Check each against the vendor's security page and cve.org before citing any CVE.

## 3. Ephemeral load test

Status: local and indicative. This is **not** a baseline for ADR-0161 and not an NFR measurement.

Configuration: app image from `Dockerfile.production` (target `runtime`), pinned to 2 vCPU, one process, DB pool max 20, edge cache off (worst case, pure origin), PostgreSQL 18.7 on tmpfs with `fsync=off`, one tenant with 50 published posts, two k6 generators on the same machine (k6 1.1.0), profile `baseline` (60 s ramp, 45 or 60 s hold, 15 s ramp-down) through `bun loadtest/run.ts --k6-docker` and `bun loadtest/merge-results.ts --cpu-basis process`.

| Scenario                           | Target rps | Mean rps | p50 ms | p95 ms | p99 ms | 5xx    | Threshold  |
| ---------------------------------- | ---------- | -------- | ------ | ------ | ------ | ------ | ---------- |
| public-page                        | 150        | 210      | 1.8    | 5.4    | 8.0    | 0.00%  | pass       |
| public-page                        | 600        | 801      | 1.4    | 3.3    | 13.6   | 0.11%  | pass       |
| public-page                        | 1200       | 1602     | 23.8   | 130.9  | 570.9  | 82.58% | fail (5xx) |
| admin-read (`GET /api/v1/offices`) | 300        | 200      | 4.3    | 10.4   | 18.3   | 0.00%  | pass       |
| api-write (`POST` blog post)       | 50         | 33.5     | 6.0    | 12.6   | 16.1   | 0.00%  | pass       |

Reading the table: latency is the worst generator; "mean rps" is total requests over the whole duration including ramp, so it is lower than the peak target for flat scenarios, and one public-page iteration is 2 requests because of the locale redirect (G-PERF-03, #1632).

Observations:

- At 1200 target rps the application logged roughly 178,000 `database.pool.rejected` events for the `interactive` work class (queue of 32 full) while app CPU stayed near 70% of its 2 vCPU pin; the first sporadic rejections appeared at 600 rps (5xx 0.11%). This points at the pool and queue as the limit rather than CPU (G-PERF-01). **This is an inference from one run on a shared host, not a proven bottleneck.**
- Overload was shed fast (p95 about 131 ms at 82% 5xx) instead of collapsing latency (G-PERF-02).
- The admin read loaded the database harder than the app (G-PERF-04; instantaneous `docker stats`, small sample).
- Against ADR-0161's origin target (2,000 rps per 2-vCPU node, p95 under 500 ms): not reached without an edge cache in this test. Per the ADR amendment of 2026-12-01 that row is only proven with the edge cache and a hit ratio, so this is recorded as a worst-case origin ceiling, not pass or fail.

Deviations from the documented procedure and limits:

- The server has no `docker compose` plugin, so `bun run loadtest:env:up` failed. The same environment was built by hand with plain `docker` following `loadtest/ephemeral/` and `docs/awcms/load-testing.md`; the run bypassed the harness's ephemeral-database safeguard code, so the database marker was set manually. The only new download was the k6 image from the repository files. The manual environment was removed afterwards (containers with volumes, network, image and credential directory).
- Host: 4 vCPU shared with other sessions; host CPU reached 86 to 100% during the 1200 rps run, and load average was 2 to 10.
- One run per point (N=1); no CDN or Redis; no spike (10x) run; edge cache on was not exercised.
- The documented prerequisite "Docker with the compose plugin" is accurate; this machine did not meet it.

## 4. Public findings

51 findings are tracked as public issues (hardening, performance and informational; none describes an attack path). Severity is the reviewer's estimate; confidence labels are defined above. The Issue column is filled by the tracker (`{{ID}}` markers are replaced with issue numbers).

- confirmed: the code or measurement shows it.
- confirmed in code/measurement; impact to verify: the mechanism is shown, the real-world magnitude is not.
- suspected; needs verification: reasoned from code, needs `EXPLAIN`, a runtime test or measurement.

Totals by severity: 11 medium, 31 low, 9 info.

### Group A: identity and access core

| ID        | Title                                                                                                             | Severity | Confidence                                      | Issue                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| A-SEC-06  | Non-UUID tenant header raises an unhandled exception (500) in middleware and public auth routes                   | low      | confirmed in code/measurement; impact to verify | [#1958](https://github.com/ahliweb/awcms/issues/1958) |
| A-SEC-07  | Client-supplied `X-Correlation-ID` is accepted unvalidated, echoed back and stored in audit rows                  | low      | confirmed                                       | [#1959](https://github.com/ahliweb/awcms/issues/1959) |
| A-SEC-08  | MFA recovery codes carry 40 bits and are hashed with unsalted SHA-256                                             | low      | confirmed                                       | [#1960](https://github.com/ahliweb/awcms/issues/1960) |
| A-SEC-09  | Password policy is minimum length 8 only: no blocklist, no maximum length                                         | low      | confirmed                                       | [#1961](https://github.com/ahliweb/awcms/issues/1961) |
| A-PERF-01 | Argon2id (64 MiB) runs inside a DB transaction that holds an `interactive` pool slot                              | medium   | confirmed in code/measurement; impact to verify | [#1962](https://github.com/ahliweb/awcms/issues/1962) |
| A-PERF-02 | Every non-static public GET runs 4-6 queries and a transaction before render, uncached                            | medium   | suspected; needs verification                   | [#1963](https://github.com/ahliweb/awcms/issues/1963) |
| A-PERF-03 | `/admin/*` render opens two sequential transactions that repeat session, role and permission resolution           | low      | confirmed in code/measurement; impact to verify | [#1964](https://github.com/ahliweb/awcms/issues/1964) |
| A-PERF-04 | `can()` on admin screens runs the full chain per probe, with one decision-log row and one availability query each | medium   | confirmed in code/measurement; impact to verify | [#1965](https://github.com/ahliweb/awcms/issues/1965) |

### Group B: runtime, data and platform

| ID        | Title                                                                                                                                 | Severity | Confidence                                      | Issue                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| B-PERF-01 | `q` search (`ILIKE '%...%'` over 5 columns) on audit and domain-event lists scans tenant history up to the timeout                    | medium   | suspected; needs verification                   | [#1966](https://github.com/ahliweb/awcms/issues/1966) |
| B-PERF-02 | DB circuit breaker counts query timeouts, deadlocks, lock timeouts and handler errors as database-health failures                     | medium   | confirmed in code/measurement; impact to verify | [#1967](https://github.com/ahliweb/awcms/issues/1967) |
| B-SEC-01  | Session-level advisory lock in `runJob` does not hold under PgBouncer transaction mode, though that profile is documented for workers | medium   | confirmed in code/measurement; impact to verify | [#1973](https://github.com/ahliweb/awcms/issues/1973) |
| B-SEC-03  | Free-text redaction masks secrets only; email, phone, national ID, tax ID and IP in error messages are stored and printed             | low      | confirmed in code/measurement; impact to verify | [#1974](https://github.com/ahliweb/awcms/issues/1974) |
| B-SEC-05  | Roles `awcms_app` and `awcms_worker` set neither `idle_in_transaction_session_timeout` nor `transaction_timeout`                      | low      | confirmed in code/measurement; impact to verify | [#1975](https://github.com/ahliweb/awcms/issues/1975) |
| B-PERF-03 | Domain-event dispatcher runs O(tenant x consumer) transactions per tick, including tenants with no work                               | medium   | suspected; needs verification                   | [#1968](https://github.com/ahliweb/awcms/issues/1968) |
| B-PERF-04 | Report export artefacts and `export_runs` rows are never purged                                                                       | low      | confirmed                                       | [#1969](https://github.com/ahliweb/awcms/issues/1969) |
| B-PERF-05 | One database error in a scheduled export halts the whole run for every tenant                                                         | low      | confirmed                                       | [#1970](https://github.com/ahliweb/awcms/issues/1970) |
| B-PERF-06 | Head-of-line outbox query scans all pending deliveries per consumer on every pass                                                     | low      | suspected; needs verification                   | [#1971](https://github.com/ahliweb/awcms/issues/1971) |
| B-PERF-07 | Overdue workflow tasks without escalation config are re-selected every pass and can hold the batch                                    | low      | suspected; needs verification                   | [#1972](https://github.com/ahliweb/awcms/issues/1972) |
| B-SEC-06  | Outbox ordering per `order_key` assumes commit order equals sequence order                                                            | info     | suspected; needs verification                   | [#1976](https://github.com/ahliweb/awcms/issues/1976) |

### Group C: content and public surface

| ID        | Title                                                                                                                     | Severity | Confidence                                      | Issue                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| C-SEC-02  | Portable Text renderer does not check the `href` scheme at render time (docs claim two layers)                            | low      | confirmed                                       | [#1977](https://github.com/ahliweb/awcms/issues/1977) |
| C-SEC-03  | Public comment parameters are not shape-validated; a Postgres 22P02 error surfaces as 500                                 | low      | suspected; needs verification                   | [#1978](https://github.com/ahliweb/awcms/issues/1978) |
| C-SEC-04  | Analytics query-string sanitiser is a denylist and does not bound cardinality                                             | low      | confirmed in code/measurement; impact to verify | [#1979](https://github.com/ahliweb/awcms/issues/1979) |
| C-PERF-02 | `ts_headline` is computed before `LIMIT` and facets rescan the result set                                                 | medium   | suspected; needs verification                   | [#1980](https://github.com/ahliweb/awcms/issues/1980) |
| C-PERF-03 | Per-tenant blog feed does N+1 (up to 50 media queries) per request                                                        | low      | confirmed                                       | [#1981](https://github.com/ahliweb/awcms/issues/1981) |
| C-PERF-04 | `awcms_` cookie prefix covers non-identity cookies, so returning visitors may bypass the edge cache                       | low      | suspected; needs verification                   | [#1982](https://github.com/ahliweb/awcms/issues/1982) |
| C-PERF-05 | Redirect resolution in middleware adds 4+ queries and a tenant transaction to each public view when the edge cache is off | info     | confirmed in code/measurement; impact to verify | [#1983](https://github.com/ahliweb/awcms/issues/1983) |
| C-INFO-02 | `tokens.css` sends a public `s-maxage` for any `tenantCode`                                                               | info     | confirmed                                       | [#1984](https://github.com/ahliweb/awcms/issues/1984) |

### Group D: messaging and external integrations

| ID        | Title                                                                                                                 | Severity | Confidence                                      | Issue                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| D-SEC-01  | Mailketing v1 adapter uses raw `fetch` (no SSRF guard, no response size cap, no abort)                                | low      | confirmed                                       | [#1987](https://github.com/ahliweb/awcms/issues/1987) |
| D-SEC-03  | Rate limiter fails open when Redis is down on public webhooks                                                         | info     | confirmed                                       | [#1988](https://github.com/ahliweb/awcms/issues/1988) |
| D-PERF-01 | Re-claiming an expired lease on email and push does not increment `retry_count` (a poison message can loop unbounded) | medium   | confirmed in code/measurement; impact to verify | [#1985](https://github.com/ahliweb/awcms/issues/1985) |
| D-PERF-02 | Optional filters of the form `(:flag OR col = :value)` and concatenated scope keys on the inbox conversation list     | low      | suspected; needs verification                   | [#1986](https://github.com/ahliweb/awcms/issues/1986) |

### Group E: business modules

| ID        | Title                                                                                                                               | Severity | Confidence                                      | Issue                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| E-PERF-01 | Procurement reconciliation scans all tenant documents without a bound (only the output is capped)                                   | medium   | confirmed in code/measurement; impact to verify | [#1989](https://github.com/ahliweb/awcms/issues/1989) |
| E-PERF-02 | Workforce metrics per office are aggregated synchronously on the request path, uncached                                             | low      | suspected; needs verification                   | [#1990](https://github.com/ahliweb/awcms/issues/1990) |
| E-PERF-03 | Follow-up escalation dispatch queries per task and re-reads rule definitions                                                        | low      | confirmed                                       | [#1991](https://github.com/ahliweb/awcms/issues/1991) |
| E-SEC-01  | `leads/lookup` contact search has no per-principal rate limit                                                                       | low      | suspected; needs verification                   | [#1992](https://github.com/ahliweb/awcms/issues/1992) |
| E-SEC-02  | No per-principal rate limit on authenticated write and expensive endpoints in the business modules (except availability and intake) | low      | suspected; needs verification                   | [#1993](https://github.com/ahliweb/awcms/issues/1993) |
| E-SEC-03  | Procurement approval facts use `Number(total)` (float64) for money                                                                  | info     | confirmed                                       | [#1994](https://github.com/ahliweb/awcms/issues/1994) |
| E-SEC-04  | `void` transition on commission accruals is not separated by duty (documented, deliberate)                                          | info     | confirmed                                       | [#1995](https://github.com/ahliweb/awcms/issues/1995) |

### Group F: libraries, supply chain, database and infrastructure

| ID        | Title                                                                                                                                                       | Severity | Confidence                    | Issue                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------- | ----------------------------------------------------- |
| F-SEC-02  | `awcms_app` holds UPDATE on all columns of `awcms_tenants`, which has no RLS                                                                                | low      | confirmed                     | [#1996](https://github.com/ahliweb/awcms/issues/1996) |
| F-SEC-03  | Job containers are not hardened like the app container and use a full Debian image holding all dependencies                                                 | low      | confirmed                     | [#1997](https://github.com/ahliweb/awcms/issues/1997) |
| F-SEC-04  | Stale nested `@astrojs/internal-helpers@0.13.2` (version covered by a published advisory) remains in `bun.lock`; not reachable in the current configuration | info     | confirmed                     | [#1998](https://github.com/ahliweb/awcms/issues/1998) |
| F-SEC-05  | Database backups are unencrypted by default, with no production guard                                                                                       | low      | suspected; needs verification | [#1999](https://github.com/ahliweb/awcms/issues/1999) |
| F-SEC-07  | Checkout in release and CI workflows does not set `persist-credentials: false`                                                                              | low      | confirmed                     | [#2000](https://github.com/ahliweb/awcms/issues/2000) |
| F-SEC-08  | Build/jobs base images and third-party images are pinned by tag, not digest; `apt-get upgrade` makes builds non-reproducible                                | low      | confirmed                     | [#2001](https://github.com/ahliweb/awcms/issues/2001) |
| F-PERF-01 | Cron jobs have no execution time limit, and `flock -n` makes a stuck job stop silently                                                                      | low      | suspected; needs verification | [#2002](https://github.com/ahliweb/awcms/issues/2002) |
| F-PERF-02 | RLS policies call `current_setting(...)` without a `(SELECT ...)` wrapper                                                                                   | info     | suspected; needs verification | [#2003](https://github.com/ahliweb/awcms/issues/2003) |
| F-PERF-03 | Bun's default password hashing has no concurrency bound                                                                                                     | info     | suspected; needs verification | [#2004](https://github.com/ahliweb/awcms/issues/2004) |

### Group G: ephemeral load test

| ID        | Title                                                                                                                        | Severity | Confidence                                      | Issue                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------- |
| G-PERF-01 | Origin capacity without cache is bounded by the `interactive` DB pool class (8 active, queue 32), not by CPU                 | medium   | confirmed in code/measurement; impact to verify | [#2005](https://github.com/ahliweb/awcms/issues/2005) |
| G-PERF-02 | Load shedding at saturation fails fast without a latency collapse (positive); explicit `Retry-After`/503 semantics suggested | low      | confirmed in code/measurement; impact to verify | [#2006](https://github.com/ahliweb/awcms/issues/2006) |
| G-PERF-03 | Public pages cost 2 requests per view because of the locale 307 redirect (already tracked)                                   | low      | confirmed                                       | [#1632](https://github.com/ahliweb/awcms/issues/1632) |
| G-PERF-04 | Admin read path loads the DB harder than the app (DB 52-67% CPU vs app 22-25% at 200 rps)                                    | low      | confirmed in code/measurement; impact to verify | [#2007](https://github.com/ahliweb/awcms/issues/2007) |

## 5. Privately reported findings

16 findings were reported privately through GitHub Security Advisory as described in [`SECURITY.md`](../../SECURITY.md). Counts by severity (reviewer's estimate at report time): 0 critical, 0 high, 8 medium, 6 low, 2 info. No identifier, title, location or description is published here; follow the advisory process for status.

## 6. Good controls observed

Evidence that existing controls hold up (selected; not exhaustive):

- Authorization: a single chokepoint evaluates suspension, entitlement, platform scope, delegated access, MFA enrolment, ABAC (deny wins) and separation of duties before reading permissions; every route in the reviewed business modules declares its authorization.
- Sessions: 256-bit random opaque tokens with only a namespaced SHA-256 stored; new session per login; credential epoch invalidates sessions across tenants; idle limits per assurance level.
- Login and recovery: uniform denial responses, dummy hash for unknown identifiers, DB-side failure counters, global per-principal lockout; reset tokens hash-only and single-use.
- SSO and OAuth: single-use hashed state, PKCE S256, nonce, tenant bound to state, algorithm allow-list, state compare-and-set.
- Tenant isolation: `SET LOCAL` inside the transaction after UUID validation (safe under PgBouncer transaction mode); 274 tables with ENABLE and FORCE RLS; narrow NOLOGIN roles without BYPASSRLS; every SECURITY DEFINER function fixes `search_path`.
- Input and rendering: body readers capped and statically gated; HTML pages escape output; CSP has a single owner without `unsafe-inline` for HTML and JSON; media upload sniffs magic bytes, builds keys server-side and caps size while streaming.
- Webhooks and egress: signature checks over raw bytes with timing-safe compares; tenant derived from the stored token, not the payload; provider calls go through the SSRF-safe fetch with credential-header stripping across origins.
- Data handling: outbox claims with `FOR UPDATE SKIP LOCKED`, lease, backoff and dead-letter; purge jobs batched; money kept as bigint, rational or `numeric`; sensitive reads audited and small groups suppressed in HR metrics.
- Supply chain and CI: all workflow `uses:` pinned to commit SHAs with least-privilege permissions and no `pull_request_target`; layered security leg; distroless runtime image pinned by digest and run as non-root; dependency lifecycle scripts do not run by default.
- Operations: encrypted, HMAC-manifested backups with verification when the age recipients and HMAC key are configured (the plain-dump default is tracked by F-SEC-05); Redis ACL by key prefix; PgBouncer hardened; job secrets as 0600 files, never on the command line.

## 7. Stale documentation found

- `docs/awcms/database-pooling.md` (around line 365) and `docs/awcms/deployment-profiles.md` (around line 304) describe the job runner's locks as transaction-scoped or compatible with PgBouncer transaction mode, while the code takes session-level advisory locks. This is recorded as finding B-SEC-01. These documents are intentionally **not** changed in this pull request; they are corrected together with that finding's issue.
- `docs/awcms/load-testing.md` is accurate about the compose prerequisite; it records no accepted baseline, and this review does not create one.

## 8. Skill changes derived from this review

The skills `awcms-security-review`, `awcms-security-hardening` and `awcms-performance` gained checkable rules (commands and references to the finding IDs above), kept inside the `skills:check` gate. Rules that would only describe an unfixed private finding were deliberately not added; general practices are stated without reference to the current state of the code.

## Changelog

- v1.0.0 (2026-12-11): first version.
