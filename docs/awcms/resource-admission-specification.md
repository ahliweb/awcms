🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](resource-admission-specification.id.md)

# Identity-aware resource admission — specification and contract trace

- Version: 0.1.0
- Date: 2026-12-01
- Status: PROPOSED specification, pre-Gate 9. Not an accepted ADR, not an implemented feature, not production evidence, no gate approval and no compliance claim.
- Related issue: #1541 (acceptance: threat/control/API/test trace, rollout and owner, coordination)
- Builds on: [`identity-aware-resource-admission-research.md`](identity-aware-resource-admission-research.md) (research and ADR proposal, merged in #1542). That document holds the problem statement, the alternatives and the reference verification; this one does not repeat them. It turns the proposal into a traceable specification.
- Evidence snapshot: `origin/main` at `7ab74de9` (2026-12-01), static reading only. Nothing here was executed against a deployment or a real Redis.
- Scope limit: no auth bypass, no production threshold, no dependency admission, no benchmark claim. Every numeric value quoted from the code is a current default, not a recommendation.

## 1. Baseline, verified against the code

Each statement below was checked by reading the cited file at the snapshot. "Not executed" means exactly that.

| #   | Statement                                                                                                                                                                                                                                                                                                                                                                    | Evidence                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | One limiter, fixed window, keyed by a caller-built string. The in-process path anchors the window on the first hit; the shared (Redis) path puts `floor(now / windowMs)` in the key, so the two anchors differ.                                                                                                                                                              | `src/lib/security/rate-limit.ts:172` (`checkRateLimit`), `:365` (`checkSharedRateLimit`)                                                                              |
| B2  | Redis configured but failing: the shared limiter allows (fail open), by design, with the per-identity lockout in PostgreSQL named as the compensating control. No Redis configured: in-process counting.                                                                                                                                                                     | `src/lib/security/rate-limit.ts:1-45` (header), `:365-432`                                                                                                            |
| B3  | The shared path issues `INCR`, then a separate `PEXPIRE` on the first hit whose failure is swallowed; refund is a bare `DECR` on the current window key. Lifecycle and refund semantics are the subject of #1540 (PR #1557, open at the snapshot), not of this document.                                                                                                     | `src/lib/security/rate-limit.ts:393-415`, `:455-492`                                                                                                                  |
| B4  | The in-process map is bounded (sweep plus a hard cap that evicts the soonest-to-expire counters), so memory is bounded at the price of forgetting live counters under a flood.                                                                                                                                                                                               | `src/lib/security/rate-limit.ts:65-150`                                                                                                                               |
| B5  | Client IP: `X-Forwarded-For` is read only when `TRUSTED_PROXY_ENABLED=true`, counted from the right by `TRUSTED_PROXY_HOP_COUNT`; a shorter chain falls back to the socket address. Production config must state `TRUSTED_PROXY_ENABLED` explicitly. `resolveClientIp` performs no IP canonicalization or format validation.                                                 | `src/lib/security/rate-limit.ts:262-315`; `scripts/validate-env.ts:135-136,1844-1846`                                                                                 |
| B6  | The effective instance count is read from `APP_INSTANCE_COUNT` only; the multi-instance-without-Redis case is a logged error once per process. Replicas times processes is the subject of #1503 (PR #1567, open at the snapshot) and ADR-0172.                                                                                                                               | `src/lib/security/rate-limit.ts:323-348`; ADR-0172                                                                                                                    |
| B7  | Auth routes use one paired helper: a per-source bucket (default 60 per 60 s, checked first) plus the per-tenant bucket `ip:tenant:scope`. The tenant value is the raw `x-awcms-tenant-id` header and is attacker-chosen; only the source bucket is unforgeable. Nine auth routes are pinned to the helper by a test.                                                         | `src/lib/security/auth-rate-limit.ts:56-130`; `tests/auth-source-rate-limit.test.ts:146-190`                                                                          |
| B8  | Session introspection (`GET /api/v1/auth/session`): machine-credential tokens are refused first; then one bucket `session-introspect:<ip>` (60 per 60 s) runs in `beforeTransaction`, before the token is verified. The 429 carries `no-store` and `Retry-After`. There is no actor or tenant dimension.                                                                     | `src/pages/api/v1/auth/session.ts:38,64-90`                                                                                                                           |
| B9  | Public search: one bucket `site-search:query:<ip>`, before the origin is classified; the 429 carries `Retry-After` and `Vary: Origin`; no `no-store` header is set on this path.                                                                                                                                                                                             | `src/pages/api/v1/site-search/query.ts:80-110`                                                                                                                        |
| B10 | Worker poll: after a body cap, a per-IP bucket (600 per 60 s) runs first; then a bucket on the body-claimed `(tenant_id, worker_id)` pair (120 per 60 s) runs before contract validation and before signature verification (`verifyWorkerEnvelope`). The file documents the claimed-pair bucket as resettable by rotating `worker_id`; the IP bucket is the aggregate bound. | `src/pages/api/v1/omes/worker/poll.ts:41-48,70-125,136-148`                                                                                                           |
| B11 | The public contract must declare 429 (and `Retry-After`) exactly where a handler reaches a limiter helper, and `Idempotency-Key` where it is read; this is enforced statically per handler. That is a contract-presence gate, not a behavior test of any limit.                                                                                                              | `tests/openapi-rate-limit-and-idempotency-declared.test.ts`; issue #1385 (closed, contract work)                                                                      |
| B12 | The limiter is reached from about 60 route and application files; `refundSharedRateLimit` is used by the Telegram, Mailketing and WhatsApp webhook paths (charge, then refund when the request is refused for another reason).                                                                                                                                               | `grep checkSharedRateLimit\|checkRateLimit\|checkAuthRateLimit src`; refunds in `src/modules/telegram-engagement`, `src/modules/email` and the WhatsApp webhook route |
| B13 | Existing tests cover: shared counting across two limiter instances, TTL set on the first hit, Redis-outage allows, `X-Forwarded-For` arithmetic, the paired auth helper, bucket eviction. They use a fake Redis client, not a real Redis; there is no parallel-request test, no refund-idempotency test and no multi-process test.                                           | `tests/shared-rate-limit.test.ts`, `tests/rate-limit-trusted-proxy.test.ts`, `tests/auth-source-rate-limit.test.ts`, `tests/rate-limit-bucket-eviction.test.ts`       |

Not verified at this snapshot (assumed, needs verification before any design is accepted): the exact Redis topology and version of any deployment, whether the real ACL allows every command a future atomic script would need, the measured per-route cost of expensive operations, and whether any deployed proxy appends or overwrites `X-Forwarded-For`.

The issue text describes session introspection as source-IP scoped and worker polling as an IP-plus-unverified-pair check before signature verification. B8 and B10 confirm both statements as written; the research document had marked them not verified. This closes the gap for the statement, not for the behavior (nothing was run).

## 2. Route inventory

Stage: PRE = the decision runs before the credential is verified, POST = after. The table is the minimum needed to trace the acceptance scenarios; the full table is produced mechanically in the implementation phase (section 8, P1), never by hand.

| Surface                                  | Stage | Dimensions today                                          | Verified identity available at that point                | Gap against the proposal                                                                 |
| ---------------------------------------- | ----- | --------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `POST /auth/login`, `register`, MFA, ... | PRE   | source (shared), tenant claim + source (paired helper)    | none (claimed tenant, claimed login identifier)          | PostgreSQL lockout is the account control; no global bucket, no cost unit                |
| `GET /auth/session` (introspection)      | PRE   | source only                                               | none yet (the token is checked inside the handler)       | A valid, rotating token never gets an actor bucket; a shared egress shares 60 per minute |
| `GET /site-search/query`                 | PRE   | source only                                               | none (anonymous)                                         | No tenant aggregate, no cost unit for expensive queries                                  |
| `POST /omes/worker/poll`                 | PRE   | source; claimed `(tenant, worker)` pair                   | none until `verifyWorkerEnvelope`                        | The pair bucket is not authority; no post-verification worker or tenant bucket           |
| Authenticated admin and tenant routes    | POST  | none from this limiter (access control is ABAC, not rate) | verified session, tenant context, authorization decision | No actor, tenant or cost quota. Out of scope until the route matrix of P1 exists         |

## 3. Bucket dimensions and canonical keys

Independent bucket dimensions. A request is charged to every dimension that applies at its stage; the stricter decision wins.

| Dimension       | Stage | Trusted source of the value                                                       | Purpose                                                    |
| --------------- | ----- | --------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `network`       | PRE   | canonical IP from the proxy rule of section 5.1; never a caller-supplied ID       | anonymous volumetric bound, necessary but not sufficient   |
| `global`        | PRE   | constant per policy                                                               | protects the process and the database from aggregate load  |
| `claim`         | PRE   | claimed tenant, claimed worker, target identifier; HMAC-pseudonymized and bounded | attempt signal only; never an authority and never a quota  |
| `actor`         | POST  | verified principal from the authorization context, not the token string           | per-user fairness; survives session rotation               |
| `tenant`        | POST  | verified tenant from the authorization context                                    | noisy-neighbor bound; per-tenant aggregate                 |
| `operation`     | POST  | server route registry, not a request field                                        | per-operation capacity and cost units                      |
| `cost`/`active` | POST  | policy cost units, active work count                                              | expensive work and concurrency, separate from arrival rate |

Key rules (proposed): fixed-order, length-prefixed fields so two different tuples cannot serialize to the same key; namespace by deployment and policy version; a purpose-specific HMAC (rotating, with overlap) for any identifier that is personal or secret; a hard bound on distinct keys per dimension, with the eviction rule stated per policy; no raw token, OTP, email or IP in a log line or a metric label.

## 4. Policy contract (versioned; design, not schema)

The contract below is documentation. This document introduces no file format, loader or table.

| Field                         | Meaning                                                                | Validation rule (CI, when implemented)                              |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `policyId`, `version`         | stable identifier and monotonically increasing integer                 | unique; a changed body requires a new version                       |
| `owner`                       | a named role, not a person                                             | must resolve to an entry of the owner register (section 8)          |
| `operation`, `stage`          | route or operation id; PRE or POST                                     | every non-public route maps to exactly one policy; no orphan policy |
| `dimensions[]`                | subset of section 3 with the trusted resolver name                     | a PRE policy may not use `actor`, `tenant` or `operation`           |
| `algorithm`                   | `fixed_window` (current contract), `token_bucket` or `sliding_counter` | only values from an approved list; default stays `fixed_window`     |
| `capacity`, `window`/`refill` | positive integers; cost per request is a positive integer              | rejected if zero, negative, non-integral or unbounded               |
| `maxActive`, `leaseTtl`       | concurrency bound and lease lifetime                                   | required when `cost` is present on expensive work                   |
| `store`                       | `process`, `redis` or `postgres`                                       | `postgres` required for any hard money or paid-AI budget            |
| `failureClass`                | `fail_open_advisory`, `fail_closed_dependency`, `local_emergency`      | chosen explicitly; no implicit default for a new policy             |
| `overshootBound`              | declared maximum admitted cost above capacity per scope                | recorded; compared with measured overshoot in tests                 |
| `exceptionExpiry`             | date after which a documented exception stops applying                 | an expired exception fails CI                                       |
| `telemetry`                   | label set limited to policy, route, outcome, reason class              | any other label fails the metric lint                               |

Decision vocabulary: `ALLOW`, `THROTTLED`, `DEPENDENCY_UNAVAILABLE`.

| Decision                 | HTTP                                                                      | Headers                                                          | Retry rule for the caller                                                         |
| ------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `THROTTLED`              | 429 (RFC 6585)                                                            | `Retry-After` in whole seconds; `Cache-Control: no-store`        | retry after the delay with jitter; mutations only with the same `Idempotency-Key` |
| `DEPENDENCY_UNAVAILABLE` | 503, only when a required authority (for example a budget ledger) is down | `Retry-After` when a bound is known; `Cache-Control: no-store`   | bounded retry with jitter; never blindly retry a mutation or an ambiguous spend   |
| `ALLOW`                  | the route's own status                                                    | none added; IETF `RateLimit` fields stay optional pending an RFC | not applicable                                                                    |

Observed gap against this vocabulary: B9 sets no `no-store` on the search 429, and the worker-poll 429 sets only `Retry-After` and uses the worker contract's body. Whether to align them is a contract decision for the implementation phase (it changes public responses); it is recorded here, not made.

## 5. Control specifications

### 5.1 Proxy origin and canonical IP

- Trust `X-Forwarded-For` only behind an authenticated, isolated origin: the deployment must show that traffic reaches the process only through the declared hops. The current rule (B5) is correct for the appending-proxy case and falls back to the socket address on a short chain.
- Proposed additions: canonicalize the selected value (parse as IPv4 or IPv6, reject non-IP text, normalize the IPv6 representation, treat an IPv4-mapped IPv6 address as its IPv4 form, and apply one stated prefix length for IPv6 so one subscriber cannot hold a huge number of buckets); on a malformed value, fall back to the socket address and count the event. Today a malformed entry is used verbatim as the bucket key (B5), bounded only by the map cap (B4).
- A request that reaches the origin directly while `TRUSTED_PROXY_ENABLED=true` is an operator error to detect, not to tolerate; the detection method (a proxy-set secret header, a mutual-TLS peer check, a network ACL) is an owner decision (section 10).

### 5.2 Pre-auth stage

Source and global buckets plus bounded `claim` signals. Invalid-token traffic stays bounded by `network` and `global` and receives the same response and comparable timing as an unknown tenant or account (anti-enumeration; see S02 and S03). The pre-auth stage never reads a database row to decide, so an attacker cannot make the limiter itself the expensive step.

### 5.3 Post-auth stage

`actor`, `tenant`, `operation` and `cost` buckets, with values taken from the existing authorization context (the ADR-0063 chokepoint) and never from a header or body. The limiter grants nothing and cannot widen access: it runs after, never instead of, the ABAC decision and under FORCE RLS. The source ceiling is retained for verified actors (valid credentials do not remove infrastructure bounds) but is tuned separately for shared-egress networks.

### 5.4 Atomicity, overshoot and lease

- The per-bucket decision and its TTL must be one atomic unit. The overshoot bound for `fixed_window` is `L` per window plus at most `L` around a boundary (burst `2L`); for `token_bucket` with burst `B`, refill `r` and interval `t`, admitted cost is at most `B + r*t` assuming serialized state. Both are properties of the algorithm; the overshoot measured with a real Redis and parallel requests is a required test result (S07), not a claim.
- A refund is idempotent within the original window and a no-op when the key is absent or expired (the current `DECR` is not, B3; #1540 owns the fix). Attempts charged on rejection and reservations released on failure are different counters and must not share one.
- Redis cross-slot operations carry no all-key atomicity. Choose one of: sequential conservative charging of independent keys; hash-tag co-location of the keys of one decision after review; or a PostgreSQL transaction for a hard multi-scope budget. No design may assume cross-slot atomicity.
- Concurrency leases carry a TTL and a fencing token checked by the execution authority; a stale lease cannot start new work. A timeout while holding a lease means the work may have run.

### 5.5 Failure classes

| Class                    | When                                                           | Behavior                                                            | Constraint                                                                 |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `fail_open_advisory`     | edge or Redis limiter whose loss is covered by another control | allow, emit a degraded signal                                       | the compensating control must be named and tested (B2 does this for login) |
| `local_emergency`        | authentication or registration when the shared store fails     | in-process bounded ceiling, never unbounded                         | only after owner review; must not turn an outage into a lockout            |
| `fail_closed_dependency` | provider spend, payment, paid-AI, expensive export             | 503 `DEPENDENCY_UNAVAILABLE`, no new paid work, known work recovers | the durable authority is PostgreSQL, never the edge or Redis               |

### 5.6 Strict budgets

Money and paid-AI limits are business controls, not rate limits: reserve every parent budget in one PostgreSQL transaction before dispatch, under a unique idempotency key; settle the actual cost; release only a reservation known to be unused; an ambiguous external outcome stays `pending` or `unknown` and is reconciled, never counted as zero. A rate-limit token is never a monetary balance. Partial-charge semantics (what stays charged when step k of n fails) must be written per operation before implementation.

### 5.7 Algorithm comparison (properties only)

| Algorithm         | State per bucket               | Burst behavior                    | Cost of an exact guarantee     | Position                                                        |
| ----------------- | ------------------------------ | --------------------------------- | ------------------------------ | --------------------------------------------------------------- |
| Fixed window      | one counter and a TTL          | up to `2L` around a boundary      | cheap, exact within a window   | keep as the contract until an approved migration                |
| Sliding counter   | two counters                   | approximate, smoother             | approximate by construction    | candidate where measurement shows the boundary burst is harmful |
| Sliding log       | one entry per request          | exact                             | O(n) memory per bucket         | not proposed for hot paths                                      |
| Token bucket      | tokens and a last-refill time  | bounded by `B`, long-run rate `r` | needs atomic read-modify-write | candidate for weighted cost; needs a measured cost table        |
| Concurrency lease | active count and lease records | not a rate; bounds in-flight work | needs TTL and fencing          | required for expensive operations, separate from arrival rate   |

No adaptive threshold is proposed without stable telemetry and overload tests (research document section 2).

## 6. Threat, control, API and test trace

Temporary IDs (proposed); the `C` rows are in the research document. "Today" is what exists, from section 1. Every proposed test must fail when its control is removed (mutation evidence is part of the test acceptance, not an extra).

| ID  | Scenario                        | Threat                                                                                     | Control (proposed)                                                                                                                              | API / surface                                                                   | Verifying test (proposed, synthetic)                                                                                                                                | Today                                                                                                                              | Maps to |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------- |
| S01 | Shared NAT or shared BFF egress | Unrelated users share one source bucket, so one heavy user throttles the rest              | POST stage adds independent `actor` quotas and an aggregate ceiling; the source ceiling stays but is tuned for shared egress                    | 429 on introspection, search, authenticated routes; OpenAPI 429 + `Retry-After` | N synthetic actors behind one source: none throttled below its own quota until true aggregate capacity; one heavy actor does not deny the rest                      | B8, B9: source only, so collateral denial of a shared egress exists by construction (not run)                                      | C01     |
| S02 | Rotating sessions               | Many tokens from one user defeat a per-token key; invalid tokens exhaust the source budget | Key the actor bucket on the verified principal, never the token string; invalid tokens charged to `network`/`global` only, uniform 401          | `GET /auth/session` and every authenticated route                               | One principal rotating K sessions stays under one actor quota; K invalid tokens create no K keys (cardinality assertion) and give an identical response             | B8: PRE only; valid and invalid tokens share the source bucket, no per-token key (no token-rotation bypass, but no actor fairness) | C01     |
| S03 | Unverified tenant or worker     | A claimed tenant or worker ID chosen by the caller selects its own bucket                  | Claimed values are `claim` signals only (HMAC, bounded); the unforgeable bucket is `network`/`global`; verified buckets only after verification | `POST /auth/login`, `register`, `POST /omes/worker/poll`, `enroll`              | Random tenant UUID or `worker_id` per request: total admitted work stays at the source bound; a nonexistent and a real tenant answer identically in body and timing | B7, B10: the source bucket is the real bound (documented in code); the pair bucket is resettable; only B7 has a test for this      | C02     |
| S04 | Spoofed proxy header            | A forged `X-Forwarded-For` or a direct hit on the origin picks the bucket                  | Section 5.1: trusted hops, canonical IP, malformed value falls back to the socket address and is counted; origin isolation                      | every PRE route                                                                 | Forged header, extra entries, malformed text, IPv6 variants, direct-to-origin with `TRUSTED_PROXY_ENABLED=true`: the bucket is never attacker-selected              | B5: right-to-left arithmetic is tested; no canonicalization and no malformed-value test                                            | C02     |
| S05 | Per-tenant aggregate            | One tenant's many valid actors exhaust shared capacity (noisy neighbor)                    | `tenant` and `operation` buckets plus a `global` ceiling; per-tenant fairness measured demand-normalized                                        | authenticated routes, search, export                                            | Mixed-tenant workload: a tenant over quota is throttled while another at its own quota is unaffected; the global ceiling holds                                      | none: this limiter has no tenant quota (ABAC does not rate-limit)                                                                  | C05     |
| S06 | Redis failure                   | An outage either disables the limit or locks every user out                                | Per-policy `failureClass` (5.5); named compensating control; degraded signal; no cross-slot atomicity assumption                                | login (open, DB lockout), expensive work (closed, 503), budgets (PostgreSQL)    | Inject timeout before and after the command, failover, slow Redis, recovery: each policy takes its declared branch; 503 and 429 are distinguishable                 | B2: fail open everywhere; unit-tested with a fake client only, so before/after-execution cases and real failover are untested      | C06     |
| S07 | Concurrency and counter races   | Parallel requests overshoot; a refund creates credit; expiry races leave unbounded keys    | Atomic decision plus TTL; idempotent refund; lease with fencing; overshoot bound declared and measured                                          | every limited route; refund paths (Telegram, Mailketing, WhatsApp)              | Real Redis: M parallel requests at capacity C admit at most the declared bound; refunding twice is one credit; an absent key stays absent; a TTL is always present  | B3, B12, B13: split `INCR`/`PEXPIRE` and bare `DECR` (static reading; reproduction owned by #1540); no parallel test               | C03     |

Cross-scenario controls: uniform denial (a "does not exist", "is not yours" and "not allowed" answer must be indistinguishable by body, headers and timing, including the order of validation and replay of an `Idempotency-Key`), and no new log line, audit row or metric label per throttled request.

## 7. Test plan (proposed; none of it exists)

| Layer                   | Tests                                                                                                           | Can prove                                                         | Cannot prove                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------- |
| Unit (pure)             | key serialization collisions, canonical IP, algorithm arithmetic, policy validation                             | logic and boundaries                                              | Redis behavior, real timing                        |
| Static gate             | every non-public route maps to one policy; no raw header or body value reaches a bucket key; labels are limited | coverage and shape (same style as B11)                            | that a limit actually binds at runtime             |
| Integration, real Redis | parallel admission, TTL presence, refund idempotency, failure injection, failover                               | S06 and S07 with real concurrency                                 | production topology, managed-service behavior      |
| Integration, PostgreSQL | reserve, settle, reconcile, duplicate delivery, crash and restart, unknown provider outcome                     | ledger invariants under concurrency                               | provider billing behavior                          |
| Multi-process           | 1 and 2 supervised processes share one policy decision                                                          | that process count does not multiply the limit (with #1503/#1508) | multi-host behavior                                |
| Synthetic workload      | S01 and S05 shapes: shared egress, mixed tenants, legitimate bursts, abusive load, fixed seed                   | false positives, fairness, overshoot, p50/p95/p99, denied counts  | production traffic shape; no number is a threshold |
| Mutation evidence       | for each control: remove or widen it, the named test must fail, restore                                         | that the test constrains the control                              | completeness of the scenario set                   |

Reporting follows research document section 5 (hardware, seed, SHA, policy version, repeated runs, distributions, uncertainty). Tolerances are agreed with the owner before measuring; nothing here sets a threshold.

## 8. Rollout, rollback and ownership (proposed)

Phases. Each needs the previous one reviewed; none starts before Gate 9.

1. **Inventory (P1).** Generate the route-to-policy matrix, the call-site list and the refund call-site list from the code at the then-current HEAD. The output is a reviewed artifact, not a behavior change.
2. **Contract (P2).** Policy validation in CI with the current behavior expressed as policies (no change to any limit). Add missing OpenAPI 429 and `no-store` declarations only where the response already behaves that way.
3. **Shadow (P3).** Evaluate each new dimension in `shadow` mode: compute the decision, record it in the restricted telemetry, enforce nothing. Existing protections are never disabled during shadow. Exit when the owner accepts the measured false-positive and fairness report.
4. **Canary enforce (P4).** Enforce one policy for one deployment or one tenant group, with a rollback trigger written before the start (a legitimate-rejection budget agreed with the owner; not set here).
5. **General enforce (P5).** Per policy, after review and the repository's checks at that time; Gate 15 and approval before production.

Rollback: set the policy version back to the prior approved version; drain keys by TTL, with the compatibility window stated in the policy; never weaken authentication, never edit an applied migration, never bypass ABAC or RLS to relieve load. A `fail_closed_dependency` policy has a documented manual override owned by the owner role, audited and with an expiry.

Ownership (proposed roles, to be confirmed):

| Concern                                       | Owner role                                                        |
| --------------------------------------------- | ----------------------------------------------------------------- |
| Policy contract and registry                  | security/platform maintainer                                      |
| Per-route thresholds and cost units           | the owning module maintainer, approved by the platform maintainer |
| Proxy topology and origin isolation           | operations owner                                                  |
| Money and paid-AI budgets                     | finance-module owner with the security owner                      |
| Telemetry, retention, privacy review (UU PDP) | privacy/data-protection owner                                     |

## 9. Coordination with open work

States are from a read at the snapshot (nothing was changed) and move; the orchestrator, not this document, tracks them.

| Item                           | State at the snapshot                                                                                                      | Relation to this specification                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| #1503 / PR #1567               | open; effective instance count becomes replicas times `APP_PROCESS_COUNT`, above 1 requires Redis                          | Supplies the fix for B6. This specification assumes it and adds nothing to it; the S07 multi-process tests reuse its configuration     |
| #1508 / PR #1576               | open, partial; two-process coherence tests on real forked processes                                                        | Provides the harness shape for the multi-process row of section 7; this document adds the limiter-specific assertions                  |
| #1540 / PR #1557               | open; counter lifetime and non-minting refunds, reproduced against a real Redis according to its description               | Owns B3 and the refund half of S07. A dependency, not a duplicate: counter internals are not specified twice                           |
| #1385                          | closed; contract declarations (429, `Retry-After`, `Idempotency-Key`) enforced statically                                  | B11. Any new 429 or 503 contract change goes through the same gate                                                                     |
| #447, #483                     | closed; the attacker-chosen tenant key is closed in code by the paired helper (B7); #483 is the non-atomic lockout counter | The PostgreSQL lockout is the compensating control B2 relies on; whether #483's fix holds under parallel load was not re-verified here |
| #1577, #1578 (PR #1579, #1581) | open; per-process secrets that matter when the effective instance count exceeds 1 (IP hash secret, timing secret)          | Same family as the ADR-0172 gates; any pseudonymous bucket key (section 3) needs its secret shared across processes                    |
| ADR-0066, ADR-0172, ADR-0063   | accepted                                                                                                                   | Constrain this work: shared limiter, process-count gate, authorization chokepoint. No decision here changes them                       |

## 10. Decisions requested from the owner

1. Is `actor` plus `tenant` the right first increment after Gate 9, or should the first atomic issue be only the canonical IP rule (5.1) and the policy registry gate (P1, P2)?
2. How is origin isolation proven when `TRUSTED_PROXY_ENABLED=true` (shared-secret header, mutual TLS, network ACL)?
3. Which operations are `fail_closed_dependency` (spend, export) and which stay `fail_open_advisory`; confirmation that login keeps its current posture backed by the PostgreSQL lockout.
4. The IPv6 aggregation prefix and the cardinality bound per dimension (a privacy and capacity decision; no number is proposed here).
5. The owner roles in section 8, and who approves per-route thresholds and the rollout exit criteria.
6. Whether the search and worker-poll 429 responses should be aligned with the section 4 vocabulary (`no-store`), given that this changes public responses.

## 11. What this document is not

It adds no code, schema, dependency, endpoint, threshold or configuration. It does not claim that any scenario is currently exploitable: rows marked "(not run)" are static readings. It does not claim compliance with any standard or regulation. It does not approve a gate. Follow-up work is atomic issues opened only after Gate 9, with the full repository checks, a security review for `auth`/`access`/`sync` surfaces, English and Indonesian documentation, and a changeset where behavior changes.

## Changelog

### 2026-12-01 - v0.1.0

- Specification for #1541: verified baseline with file and line, route inventory, bucket dimensions and key rules, policy contract and decision mapping, failure classes, scenario trace S01 to S07 with test plan, phased rollout and rollback, owner roles, coordination table, owner decisions.
