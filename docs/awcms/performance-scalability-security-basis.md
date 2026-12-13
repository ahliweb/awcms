🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](performance-scalability-security-basis.id.md)

# Scientific basis of performance, scalability and security in AWCMS

- Version: 0.1.0
- Date: 2026-12-12
- Status: REFERENCE. Third of three companions, with [`architecture-scientific-basis.md`](architecture-scientific-basis.md) (the rules) and [`implementation-scientific-basis.md`](implementation-scientific-basis.md) (libraries, features, scripts, database). It binds nothing and supersedes no ADR.
- Scope: `main` at commit `7b396344` (2026-12-12), each number produced by the command or gate named beside it.
- Document changeset: first version.

## 1. Why these three sit in one document

Performance, scalability and security are usually written up separately, and
that is how they come to contradict each other. In this repository they share
mechanisms: the rate limiter is a security control and a saturation control; the
connection-pool cap is a scalability bound and the thing that stops one job
starving the application; the edge cache is a latency device whose
misconfiguration is a tenant-isolation defect. Treating them as one subject is
the honest arrangement, because the trade-offs are made between them, not
inside them.

The literature agrees on one framing that this document uses throughout: these
are **quality attributes**, they are measurable only against a stated scenario,
and an unmeasured attribute is an aspiration. Section 5 is therefore about what
is _not_ established.

## 2. Performance: what is measured, and what is only asserted

**Measured and gated.** Per-input worst-case bounds in
`tests/webauthn-gate-hardening.test.ts` are asserted as **maximum and p99**, not
mean, over a corpus of worst-case inputs, and the suite now also runs on the
declared Bun floor (item 8 of #1608), so the bound holds on the slowest runtime
the repository promises to support. Measured on Bun 1.3.0 at this commit: 201
pass, 2 skip, 0 fail across the five WebAuthn files.

**Basis.** Dean and Barroso's account of tail latency is the reason the mean was
abandoned here: a request that fans out waits for its slowest component, so at
scale the tail _is_ the service, and an average hides exactly the behaviour a
user feels. Reporting a maximum alongside p99 also guards the failure the
repository actually hit once — a mean that looked healthy while outliers were
the real story.

**Caching, and where it is allowed to help.** The Varnish edge cache
([ADR-0042](../adr/0042-varnish-edge-cache-auto-activation.md)) serves
host-resolved public surfaces
([ADR-0061](../adr/0061-host-resolved-public-surfaces-are-edge-cacheable.md)),
and `bun run edge-cache:surfaces:check` gates which surfaces may be cached at
all. The ABAC evaluator caches decisions
([ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)).

**Basis.** Caching is the cheapest latency win and the most dangerous one in a
multi-tenant system, because a cache key that omits the tenant turns a
performance feature into cross-tenant disclosure. Gating _which_ surfaces are
cacheable, rather than trusting each handler's headers, is complete mediation
applied to caching.

**Caveat — the one most likely to be misread.** The p99 figures in this
repository are **unit-test bounds on one machine**. They are a regression gate.
They are not a service level, not a production percentile, and not evidence
about behaviour under concurrency.

## 3. Scalability: bounded resources, and the one open question

**What was found.** Four mechanisms, each with its gate or its issue:

- **Connection pooling under PgBouncer transaction mode.** The tenant is set
  with `SET LOCAL` _inside_ the transaction, which is what makes transaction-mode
  pooling safe; `bun run db:tenant-context:check` gates it. Scheduled jobs got a
  pool cap and staggered start minutes (#1733, merged as #1948) so that the job
  fleet cannot exhaust the pool the application needs.
- **Horizontally claimable work.** The outbox is claimed with `FOR UPDATE SKIP
LOCKED` plus a lease, backoff and dead-letter, so adding a worker adds
  throughput without a coordinator and without double-processing.
- **Read scaling at the edge.** Public surfaces are served from the edge cache,
  which is the only part of the system designed to absorb a traffic spike
  without touching PostgreSQL.
- **Test-time parallelism.** CI runs integration tests in 5 shards; that is a
  pipeline property, not a runtime one, and is named here only so it is not
  mistaken for runtime scaling.

**Basis.** `SKIP LOCKED` queue claiming is the standard way to get competing
consumers out of one table without a distributed lock, and it works because the
only coordination needed is row-level. Little's law bounds what any of this can
deliver: throughput, concurrency and latency are not three independent dials,
so a pool cap is simultaneously a scalability limit and a stability guarantee.
The CALM theorem explains why the outbox scales so readily — the claim-and-mark
computation is monotone, so it needs no coordination beyond the row.

**The open question, stated plainly.** Issue #1968 — _measure and reduce the
O(tenant × consumer) transactions per tick_ — is open, and it is the honest
scalability limit of the current design: the dispatcher's per-tick cost grows
with tenants multiplied by consumers. The repository has not measured where that
becomes the binding constraint. Until #1968 is done, this architecture is known
to scale well in tenant _size_ and to have an unmeasured ceiling in tenant
_count_.

**Caveat.** One PostgreSQL instance holds all tenants
(`architecture-scientific-basis.md` §3.2). Read load can be pushed to the edge;
write load cannot. There is no sharding, and none is claimed.

## 4. Security: layered controls, and a point-in-time review

**What was found.**

| Control                      | State at this commit                                                       | Gate                                         |
| ---------------------------- | -------------------------------------------------------------------------- | -------------------------------------------- |
| Row-level security           | 276 tables with `ENABLE` **and** `FORCE`                                   | `bun run db:work-class:check`                |
| Authorisation chokepoint     | one, evaluated before any permission read                                  | `bun run access:chokepoint:check`            |
| Job database roles           | one `NOLOGIN` role per job, grants pinned                                  | `bun run db:expected-privileges:check`       |
| `SECURITY DEFINER` functions | `search_path` fixed on every one                                           | `bun run db:function-search-path:check`      |
| Release readiness            | 58 checks, 6 of them `critical` (non-zero exit)                            | `bun run security:readiness`                 |
| Static analysis and secrets  | gitleaks, `bun audit`, OpenGrep with a pinned copied rule set, betterleaks | the `keamanan / sast-rahasia-dependensi` leg |

**Static analysis deliberately excludes CodeQL.**
[ADR-0173](../adr/0173-static-analysis-runs-on-opengrep-with-a-pinned-copied-rule-set-and-a-shrink-only-baseline-and-codeql-is-retired.md)
retired it and replaced it with OpenGrep on a pinned, copied rule set with a
shrink-only baseline. The shrink-only property is the important half: a baseline
that may only get smaller cannot be used to wave a new finding through, which is
the standard failure mode of baselined static analysis.

**Basis.** Defence in depth with no single control trusted to be sufficient:
`FORCE` RLS because the owner is otherwise exempt from the policy; one
chokepoint because complete mediation requires a single mechanism; a role per
job because least privilege at the database layer means the compromise of one
job is not the compromise of the application; a fixed `search_path` because
name resolution is an attack surface distinct from the query itself. The
authentication primitives are standards rather than inventions, for the reason
given in `architecture-scientific-basis.md` §3.11.

**The review, and what its numbers mean.** The point-in-time review of
2026-12-11
([`../research/security-performance-review-2026-12-11.md`](../research/security-performance-review-2026-12-11.md))
produced **51 public findings** (11 medium, 31 low, 9 info) and **16 reported
privately** through the advisory process in [`../../SECURITY.md`](../../SECURITY.md).
At this commit **13 of the 51 public issues are closed**, of which 2 of the 11
medium ones. No finding described an attack path, and the review recorded 0
critical and 0 high.

**Caveat, and it matters more than the counts.** A review is a snapshot by one
reviewer against one commit. It is not an assurance claim, it does not expire
into one, and the 38 open issues are open work rather than accepted risk. The
repository's own §7 of that review also records two documents it knowingly left
stale pending finding B-SEC-01 (#1973) — so a reader who finds
`database-pooling.md` and `deployment-profiles.md` describing transaction-scoped
job locks has found a known, tracked inaccuracy, not a new one.

## 5. What is not established

Written out because every item here is something a reader could otherwise
assume from the presence of the machinery:

- **No accepted performance baseline exists.** `docs/awcms/load-testing.md`
  states it directly: the only runs so far are local, and no baseline is
  recorded. Published figures are _indicative_.
- **The load-test harness is closed-loop.** Schroeder, Wierman and
  Harchol-Balter showed that open and closed workload models behave _vastly_
  differently, so a fixed-virtual-user harness cannot be read as an open-world
  capacity statement. This is why the label is indicative rather than cautious
  phrasing.
- **p99 in tests is not a production percentile** (§2).
- **Tenant-count scalability is unmeasured** (§3, issue #1968).
- **No sharding, no write scale-out** (§3).
- **ABAC is not formally verified** — tests, a decision log and gates, not a
  proof.
- **Security review coverage is point-in-time, by one reviewer** (§4).
- **16 private findings remain in the advisory process**; their status is not
  published here and must be read from the advisories themselves.

## 6. References specific to this document

The shared bibliography, with per-reference verification status, is in
[`architecture-scientific-basis.md`](architecture-scientific-basis.md) §5. The
works this document leans on most:

| Reference                                                                                                                                   | Basis for                                  | Status                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------- |
| Dean, J. and Barroso, L. A. (2013), The Tail at Scale, CACM 56:74–80                                                                        | §2, tail over mean                         | verified (search, 2026-12-12); venue, volume and pages confirmed |
| Schroeder, B., Wierman, A. and Harchol-Balter, M. (2006), Open Versus Closed: A Cautionary Tale, USENIX NSDI '06, pp. 239–252               | §5, why the load test is indicative        | verified (search, 2026-12-12)                                    |
| Little, J. D. C. (1961), A Proof for the Queuing Formula L = λW, Operations Research 9(3):383–387                                           | §3, pool caps and throughput               | canonical record, not re-opened                                  |
| Hellerstein, J. M. and Alvaro, P. (2020), Keeping CALM: When Distributed Consistency Is Easy, CACM 63(9); <https://doi.org/10.1145/3369736> | §3, why the outbox needs no coordination   | verified (search, 2026-12-12)                                    |
| Saltzer, J. H. and Schroeder, M. D. (1975), The Protection of Information in Computer Systems, Proceedings of the IEEE 63(9):1278–1308      | §4, least privilege and complete mediation | canonical record, not re-opened                                  |
| Rose, S. et al. (2020), NIST SP 800-207, Zero Trust Architecture                                                                            | §4                                         | canonical record, not re-opened                                  |
| Hu, V. C. et al. (2014), NIST SP 800-162, Guide to Attribute Based Access Control                                                           | §4, §5                                     | canonical record, not re-opened                                  |
| Bass, L., Clements, P. and Kazman, R. (2021), Software Architecture in Practice, 4th ed., Addison-Wesley                                    | §1, quality attributes and scenarios       | canonical record, not re-opened                                  |
| Nygard, M. (2018), Release It!, 2nd ed., Pragmatic Bookshelf                                                                                | §3, bulkheads and circuit breakers         | canonical record, not re-opened                                  |
| Gregg, B. (2020), Systems Performance, 2nd ed., Addison-Wesley                                                                              | §2, measurement method                     | canonical record, not re-opened                                  |
| Jain, R. (1991), The Art of Computer Systems Performance Analysis, Wiley                                                                    | §5, what a measurement may claim           | canonical record, not re-opened                                  |

## 7. Related documents

- [`architecture-scientific-basis.md`](architecture-scientific-basis.md) — the architectural rules and the full bibliography.
- [`implementation-scientific-basis.md`](implementation-scientific-basis.md) — libraries, features, scripts and database.
- [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md) — the threat model.
- [`load-testing.md`](load-testing.md) — the harness, and the absence of a baseline.
- [`../research/security-performance-review-2026-12-11.md`](../research/security-performance-review-2026-12-11.md) — the review and its follow-up issues.

## Changelog

### 2026-12-12 - v0.1.0

- First version. Records performance (p99/maximum bounds, edge cache, ABAC decision cache), scalability (transaction-mode pooling, `SKIP LOCKED` claiming, pool caps, the open O(tenant × consumer) question in #1968) and security (276 forced-RLS tables, one chokepoint, a role per job, 58 readiness checks of which 6 critical, OpenGrep with a shrink-only baseline and CodeQL retired by ADR-0173) on `main` at `7b396344`, each with its gate and its published basis, plus an explicit list of what is not established.
