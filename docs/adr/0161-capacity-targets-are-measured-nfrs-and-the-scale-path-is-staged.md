🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0161-capacity-targets-are-measured-nfrs-and-the-scale-path-is-staged.id.md)

# ADR-0161 — Capacity targets are measured NFRs, and the scale path is staged

- **Status:** Accepted
- **Review:** accepted by the owner on 2026-11-12 through the standard choice dialog. This ADR adds no code; the work it names is split into issues that wait for the Definition-of-Ready gate.
- **Date:** 2026-11-12
- **Decision maker:** @ahliweb (accepted by the owner on 2026-11-12)
- **Related:** [ADR-0042](0042-varnish-edge-cache-auto-activation.md) (edge cache, fail-closed surface allow-list), [ADR-0061](0061-host-resolved-public-surfaces-are-edge-cacheable.md), [ADR-0066](0066-shared-rate-limiting-and-full-auth-surface-coverage.md) (shared rate limiting), [ADR-0083](0083-this-template-deploys-to-one-environment.md) (one environment), [ADR-0098](0098-the-cache-key-carries-the-locale-in-the-path.md), [ADR-0107](0107-a-readers-browser-may-search-and-the-origin-names-the-tenant.md); [`docs/awcms/edge-cache-architecture.md`](../awcms/edge-cache-architecture.md), [`docs/awcms/database-pooling.md`](../awcms/database-pooling.md), [`docs/awcms/database-capacity-runbook.md`](../awcms/database-capacity-runbook.md), [`docs/awcms/observability-metrics.md`](../awcms/observability-metrics.md), [`docs/awcms/standar-performa-dan-keamanan.md`](../awcms/standar-performa-dan-keamanan.md) (C14); `ahliweb/awcms-astro` (HTML cache headers, tracked there)

**Docs and governance only.** No module, migration, API path, dependency or runtime change. The ADR fixes the _shape_ of the capacity targets and the order of the scale steps. The numbers marked "initial" are proposals to be revised after the first measured baseline.

## Context

The question that triggered this ADR was "can the family serve tens of millions to billions of requests per second?". It cannot be answered as asked, and the repo has no measurement to answer a smaller version of it.

- **No load test has driven `awcms` to its limit.** The only HTTP load test known to the maintainers (July 2026, against an earlier family deployment, recorded in an internal capacity review under the internal cross-portfolio standard) reached about 620 rps through the CDN and 452 rps against the origin, with application CPU near 1.4%. The ceiling of roughly 800 rps came from the **test client**, not from the application. The repo itself has no HTTP load harness, and its benchmarks (booking, commerce) measure domain operations, not the HTTP stack.
- **Edge caching only engages under load.** Production uses `EDGE_CACHE_MODE=auto`: the TTL ramp starts at 5 requests per second sustained over a 60-second window, or a mean origin latency of 250 ms (`src/lib/edge-cache/config.ts`: `autoRequestRateThreshold: 5`, `autoLatencyThresholdMs: 250`; [`environments.md`](../awcms/environments.md) §Edge cache). A public page that is identical for every reader is therefore not cacheable by design below that rate, and the first spike pays full origin cost until the latch engages.
- **Purge does not reach the CDN.** The purge queue bans in Varnish only; the tier that answers readers is Cloudflare ([`edge-cache-architecture.md`](../awcms/edge-cache-architecture.md) §The reach limit of purging). This was recorded as **C14** and _closed by statement_ on 5 August 2026: staleness bounded by `s-maxage` ≤ 300 seconds was accepted, with the Cloudflare zone purge API named as the upgrade path "if that lag ever stops being acceptable" ([`standar-performa-dan-keamanan.md`](../awcms/standar-performa-dan-keamanan.md) §9). Longer CDN TTLs, which a higher hit ratio needs, move that acceptance.
- **The rate limiter degrades per process.** Without Redis configured, `src/lib/security/rate-limit.ts` uses an in-process `Map` (ADR-0066). That is acceptable for one instance and wrong for two.
- **Connections are budgeted per process, not across instances.** The pool defaults to 20 per client kind (`src/lib/database/client.ts`). PgBouncer support exists (`DATABASE_PGBOUNCER`, `deploy/pgbouncer/pgbouncer.ini.example`) but connections are direct by default, and `bun run database:capacity:check`, the cross-instance check, does not exist yet (the runbook's own status note). Scaling out without it can exceed PostgreSQL's connection limit.
- **The latency metric is not wired.** `http_request_duration_ms` is declared in `src/lib/observability/metrics-port.ts`, but nothing records it: the middleware call is still "planned" in [`observability-metrics.md`](../awcms/observability-metrics.md). A p95 target cannot be measured today.
- **One live deployment.** ADR-0083 chose a single environment and removed `staging`. A capacity baseline needs load, and the only deployment holds real data; where such a test may run is an open owner question (tracked as an issue).

### The formula that decides everything

```mermaid
flowchart LR
    U[Readers] --> E[CDN edge\nedge rps]
    E -->|hit ratio h| C[Served from cache]
    E -->|1 - h| O[Origin dynamic rps\n= edge rps x 1 - h]
    O --> A[App instances]
    A --> D[(PostgreSQL)]
```

**origin rps = edge rps × (1 − hit ratio).** At 1 million edge rps, a 99% hit ratio leaves 10,000 origin rps and 90% leaves 100,000. Public CMS pages are identical for all readers and can reach 99%+; admin, API and per-user data cannot use that multiplier, so their target is set separately and is far smaller. Cache hit ratio, not application speed, is the lever on the public side; the database is the lever on the authenticated side.

For scale of reference: Cloudflare reported an average of over 81 million and a peak of over 129 million HTTP requests per second across its whole network in 2025 ([Cloudflare Radar 2025 Year in Review](https://blog.cloudflare.com/radar-2025-year-in-review/)), and AWS reported a DynamoDB peak of 192 million requests per second during Prime Day 2026 ([AWS News Blog](https://aws.amazon.com/blogs/aws/all-the-numbers-amazon-prime-day-2026-powered-by-aws/)). One billion requests per second is about 7.75 times that Cloudflare peak. It is a property of a global CDN, not of one application.

## Decision

We propose the following.

1. **Capacity targets are measured NFRs.** A target is only valid if it states how it is proven. An absolute figure without a hit ratio and a latency bound is not an NFR and is not written into any document.
2. **NFR shape.** The initial values below are starting points, revised after the first measured baseline (issue on the distributed load harness).

   | Surface                     | Initial target                                                                                           | How it is proven                          |
   | --------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
   | Public cacheable pages      | An edge request rate and a **hit ratio ≥ 99%**, so origin dynamic load stays at or below 1% of edge load | Load through the CDN plus cache analytics |
   | Origin dynamic, per node    | A measured rps per node at **p95 < 500 ms**; initial target 2,000 rps per 2-vCPU node                    | Distributed load directly at the origin   |
   | Admin and authenticated API | **p95 read ≤ 500 ms, write ≤ 900 ms** at a stated number of concurrent users per tenant                  | Admin-scenario load                       |
   | Availability                | **99.9%** until a replica and high availability exist; 99.95% only after                                 | Uptime monitoring                         |
   | Spike                       | **10× normal traffic within 60 seconds** with **5xx ≤ 1%**                                               | Spike test                                |

3. **"Billions of requests per second" is an explicit non-goal.** It is not a product NFR and no stage below promises it.
4. **The scale path is staged.** Each stage has entry criteria that are measured, not asserted; the next stage starts only when the current one is measured and its entry criteria are met.

   | Stage  | Meaning                                                                                                    | Entry criteria                                                                                                                                                       |
   | ------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | **S0** | Today: a single host, single PostgreSQL, limit unmeasured                                                  | n/a                                                                                                                                                                  |
   | **S1** | Correct edge caching for public pages, a shared rate limiter, a connection pooler, a wired p95 metric      | A measured baseline from a distributed load test; public surfaces cacheable at the CDN regardless of load; purge decision made for the CDN; HTTP p95 metric recorded |
   | **S2** | Horizontal app tier with a cross-instance connection budget, read replica, jobs and SSE separated from web | S1 NFRs met in a test; Redis-backed rate limiter; PgBouncer plus the cross-instance budget check; a decision on replica topology                                     |
   | **S3** | Tenant as shard key, optional CQRS tier 2, multi-region                                                    | Not designed. Needs its own ADR when S2 is measured and a trigger is stated with numbers                                                                             |

   The owner target is **S1 → S2**. S3 is out of scope of this ADR.

5. **Work that follows** (each its own issue, S or M, waiting for the Definition-of-Ready gate): a distributed load-test harness and baseline (#1283); public surfaces always cacheable at the CDN through the existing fail-closed allow-list (ADR-0042) (#1284); purge reaching the CDN within plan limits, revisiting C14 (#1282); a shared Redis for the rate limiter (#1285); PgBouncer plus the cross-instance budget check (#1286); the HTTP p95 metric (#1287); and an owner decision on where a capacity baseline may run (#1281).
6. **Nothing here relaxes an existing invariant.** Cacheability remains a fail-closed allow-list per surface, authenticated and tenant-scoped responses stay uncacheable, and RLS remains the authorization boundary (ADR-0003).

## Consequences

- **Positive:** capacity claims become testable; the largest unknown (the real limit) gets a plan; the public side is attacked through the lever that works (hit ratio) instead of through application speed; the staged path avoids committing to sharding before it is needed.
- **Negative / trade-off:** raising the CDN hit ratio lengthens the staleness window unless purge reaches the CDN, so the CDN purge work and the C14 acceptance have to be revisited together; the load harness needs an environment that may be loaded, which is an owner decision; Redis and PgBouncer add operational components.
- **Neutral:** the initial numbers will change after the baseline; the tiered stage names are a vocabulary for planning, not a release schedule; `awcms-astro` carries its own, related ADR question for HTML cache headers and is tracked in that repo.

## Alternatives considered

- **Jump straight to tenant sharding.** Rejected for now: the tenant is a natural shard key, but no measurement shows the single-database tier is the limit, and sharding is expensive to undo. Revisit at S2 with data.
- **Keep an absolute rps target (for example "millions of rps").** Rejected: it cannot be tested without a hit ratio and a latency bound, and it invites an architecture sized for a number nobody can prove.
- **Do nothing until traffic demands it.** Rejected: edge caching engages only after load arrives, purge cannot invalidate the CDN, and the limit is unmeasured, so the first real spike would be the first test.
- **Compute at the edge instead of caching.** Rejected for public pages: per-request edge compute is billed per request and is not a substitute for a cache hit.

## Amendment 2026-12-01: the per-node origin target is proven as origin rps at a stated edge hit ratio

This is a dated note. The Decision text above is not rewritten. It restates how the **"Origin dynamic, per node"** row of §2 is proven, following owner decision K19.21 on [ADR-0172](0172-more-than-one-application-process-per-node-is-supervised-inside-the-image-behind-an-opt-in-count-and-is-gated-on-the-state-that-assumes-one-process.md) Q5 (Issue [#1509](https://github.com/ahliweb/awcms/issues/1509)).

- **Why.** The measurements behind ADR-0172 Context 3 show that processes alone cannot reach 2,000 rps **uncached** on a 2-vCPU node: two threads give a ceiling of roughly 950 to 1,400 views/s at 100% utilisation (LOCAL figures, one contended host), and the baseline in [`capacity-baseline-2026-11-22.md`](../awcms/capacity-baseline-2026-11-22.md) reached about 15% of the target uncached. A target that cannot be met uncached, and that never states the cache state it is met under, is not a valid NFR under §1.
- **Restated target.** The per-node figure is an **origin rps per 2-vCPU node at p95 < 500 ms, measured with the edge cache engaged at a stated edge hit ratio** (the public-page row of §2 sets the floor at **>= 99%**; a run states the ratio it actually had). The initial figure stays 2,000 origin rps per 2-vCPU node and stays an "initial" value revised after the first cache-on baseline (§2). The relation is the one in the ADR: origin rps = edge rps x (1 - hit ratio), so the same origin figure corresponds to an edge rate of origin rps / (1 - hit ratio) for public cacheable pages.
- **Uncached figures stay reported, not gated.** An uncached run is still recorded as the measured **worst-case ceiling** (the cold-cache and cache-bypass bound; authenticated and tenant-scoped responses stay uncacheable per §6). It is not a pass/fail of this row.
- **No invariant relaxed.** Cacheability stays a fail-closed allow-list per surface (§6, ADR-0042). Raising `APP_PROCESS_COUNT` above 1 stays gated by ADR-0172 and does not substitute for the hit ratio or for lowering CPU per request.
- **Where the comparison is documented.** [`load-testing.md`](../awcms/load-testing.md) (the "Comparing with ADR-0161" table) carries the matching wording.

## Amendment 2026-12-30 (Accepted 2027-01-02): which reads may use a replica at S2

- **Decision maker:** the owner, in the standard choice dialog of 2027-01-02 (Issue [#2474](https://github.com/ahliweb/awcms/issues/2474)): "Accept (Recommended)".
- **Accepted:** the amendment as proposed on 2026-12-30, with the 5-second limit unchanged. The acceptance adds no replica and no code.

**This amendment is Accepted (2027-01-02).** It drafts the read-routing part of the "decision on replica topology" that §4 asks for before S2 (Issue [#2474](https://github.com/ahliweb/awcms/issues/2474)). It adds no replica and no code, and it does not start S2.

**Why a rule is needed.** PostgreSQL streaming replication is asynchronous by default. A request that writes and then reads from a standby can get the old value: a record just saved, or a permission just revoked.

### What the code does today

- **A signed-in read also writes.** In the same transaction as the read, a session lookup can stamp or revoke the session (`UPDATE … FOR UPDATE SKIP LOCKED`, `src/modules/identity-access/application/session-lookup.ts`), and the access guard writes a row to `awcms_abac_decision_logs` (`access-guard.ts`, `decision-log.ts`). A hot standby refuses both: it allows no `INSERT`, `UPDATE` or `SELECT … FOR UPDATE` ([PostgreSQL 18, Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)). A tenant route can therefore not be moved to a replica as it is.
- **A public page fills the edge cache.** A purge after a change removes the pages it names from the cache. If the next reader's page is then built from a standby that lags, the old text is cached again, and it stays for the whole TTL. No later purge comes to correct it.

### The rule

1. **The default is the primary.** A read uses a replica only when it is on a list in the code, with a reason. A new read is on the primary without anyone deciding it.
2. **The unit is a transaction.** One transaction never mixes both. A failed or refused replica read may be repeated on the primary, never the other way round.
3. **Classes:**

   | Read                                                                                                                                                            | Where                                                                                                                                                          |
   | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Sign-in, session, permission, tenant status, module state, credentials and keys                                                                                 | Primary, always                                                                                                                                                |
   | Anything a person reads after a write of their own, idempotency, and every read that decides a write (`critical_transaction`, `interactive`, `background_sync`) | Primary                                                                                                                                                        |
   | Legal holds, restrictions of processing, consent, suppression lists, erasure and purge jobs (`maintenance`)                                                     | Primary, always: an old answer deletes, sends or discloses what it must not                                                                                    |
   | Exports of personal data and payroll                                                                                                                            | Primary                                                                                                                                                        |
   | Aggregated reports (`reporting`) that decide nothing                                                                                                            | Candidate: authorization runs on the primary first, then the report in a second, read-only transaction on the replica. The answer says how old its data may be |
   | Public pages, feeds and sitemaps                                                                                                                                | Primary, until a purge is sent only after the replica has replayed the change                                                                                  |
   | Progress streams (`realtime_stream`)                                                                                                                            | Primary: each tick checks access again (ADR-0075)                                                                                                              |

   Where two rows fit, the stricter one wins, with one named exception: a listed report may miss a write its reader made a moment ago, because its answer states how old the data may be. The list names routes, not the `reporting` class: that class also holds rebuilds, reconciliations and an export, and those stay on the primary.

4. **Tenant isolation does not change.** The replica connection uses the same non-owner role, sets the tenant context in the same way, and is covered by the same RLS policies. A replica is not a way around ADR-0003.
5. **A guarantee is proven, not assumed.** `synchronous_commit = remote_apply` covers only the standbys that are synchronous at that moment; with an `ANY n` quorum any `n` of the listed ones are enough, so a given standby may still lag. Waiting for a log position (`pg_last_wal_replay_lsn()` compared with the position of the write) is a possible later way. It would need its own amendment.

### Measuring the lag

One value decides, computed by the application itself:

1. Every second it notes the time on its own clock, then `pg_current_wal_lsn()` of the primary.
2. It reads `pg_last_wal_replay_lsn()` on the standby. The lag is the age of the newest noted position that the standby has replayed.
3. If the standby has replayed none of them, the lag is unknown.

The data is not older than this value. The exception is a commit made with `synchronous_commit = off`, which may be missing for up to three times `wal_writer_delay` longer (0.6 seconds by default). An idle or healthy system gives about one second. If the noting stops, the value grows, so reads go back to the primary by themselves. The writes of the request itself do not change it, and only one clock is used. `now() - pg_last_xact_replay_timestamp()` is not used: it grows while the primary is idle, and right after a write on a quiet system it gives the age of the write before.

The rule assumes that the standby follows the primary whose positions were noted. After a failover all notes are dropped, so the lag is unknown at first; the rest of failover belongs to the open topology decision.

`pg_stat_replication` is for the operator only: it hides most columns from a role without `pg_read_all_stats`, and `replay_lag` is empty once an idle standby has caught up. The application role gets no new right.

**Limit:** proposed 5 seconds, an initial value like the others in §2. Above it, or when the lag is unknown or one of the reads above fails, replica reads go back to the primary. If the primary cannot carry them, the report is refused with 503 and `Retry-After`. An old answer is never given without saying so; the age it states is this lag.

### The test

It runs in CI against a real primary and standby, before the first read is moved. The standby has `recovery_min_apply_delay = '30s'`, and `synchronous_commit` is below `remote_apply` (with `remote_apply` every commit would wait for the delay).

**Part A, routing.** The fallback of the limit and the retry on the primary would hide a wrong list, so both are off here: the lag check is replaced by one that always answers "within the limit", and a failed replica read is an error.

1. Save a record, revoke a permission, and place a legal hold on the primary. A direct query on the standby must still show the old state; otherwise the test proves nothing.
2. Through the application: the saved record is returned as new, the revoked permission is refused, and the purge skips the held row.
3. **The test must be able to fail.** A probe that reads the saved record and writes nothing is on the primary by default and returns the new value. Put on the replica list, the same probe must return the old one.

Part A must end within the 30 seconds of the delay. Past that, step 3 fails; it does not pass by mistake.

**Part B, fallback.** The real lag check is on. A report request writes a decision-log row, which holds the standby for 30 seconds, so the test never polls with reports.

1. Query the standby directly until it has replayed the current position of the primary, and wait 2 seconds. One listed report must use the replica.
2. Write once more and wait 10 seconds without any request: more than the limit, less than the delay. The report must go to the primary.
3. Repeat step 1. The report uses the replica again, although nothing else has been written.

### Open for the owner

- Accepted 2027-01-02 as proposed (see the decision record above).
- The 5-second limit: accepted with the amendment on 2027-01-02.
- The topology itself (how many standbys, where, and failover) stays open and waits for the measured baseline (#1283).
