🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.id.md)

# ADR-0193 — Authenticated write and heavy routes get a default per-principal rate limit in the route factories, with a reasoned opt-out

- **Status:** Accepted
- **Review:** accepted by the owner on 2026-12-17 through the standard choice dialog, with every recommendation; the answers to the five questions are in the Owner decisions section. The acceptance itself changes documents only: the code on `main` still behaves as described in Context until the implementation steps of the Migration plan land, each in its own PR.
- **Date:** 2026-12-16
- **Decision maker:** ahliweb (owner). Accepted 2026-12-17, recorded on Issue #1993. The owner's direction of 2026-12-16 (recorded on issue #1993) is: the ADR proposes a DEFAULT limiter in `defineTenantRoute`, per principal and per route class, with an explicit, reasoned opt-out. The two alternatives the owner did not choose are in "Alternatives considered". The numbers below were proposals for that approval; the owner accepted them as the starting points for `report` mode (Owner decisions).
- **Related:** [ADR-0066](0066-shared-rate-limiting-and-full-auth-surface-coverage.md) (the shared limiter this ADR builds on), [ADR-0073](0073-suspension-is-a-service-state-not-a-login-state.md) (the first reasoned, default-refuse field on the factories, `allowedWhileTenantSuspended`), [ADR-0121](0121-tenant-route-authorize-any-of-array-form.md) (a factory extension), [ADR-0049](0049-machine-credentials-and-session-introspection.md) (machine credentials), Issue #255 (`defineTenantRoute`), Issue #1385 and Issue #1395 (the contract must declare `429`), Issue #1993 (this issue).

> **Number and title of the reference ADRs.** The issue brief names "ADR-0073 (tenant route factory)". The factory itself was introduced by Issue #255 and has no ADR of its own; ADR-0073 is the one that added the reasoned field (`allowedWhileTenantSuspended`) this ADR copies as a pattern. Number 0193 is the next one after 0191 and the 0192 that open PR #2105 uses; if another ADR lands first, renumber before merge.

## Context

Verified at `origin/main` `1a3b5e2df`.

**The threat.** An authenticated caller, or a stolen or leaked session or machine credential, repeats a request the route is allowed to serve. Nothing is bypassed: authentication, ABAC and RLS all pass. The damage comes from volume:

- **Cost amplification.** Routes that send email or WhatsApp, enqueue push, run a report or an export, build a search index or read a large projection cost the operator money or a shared resource per call (`email/announcements`, `whatsapp/messages`, `push/test`, `reports/*`, `site-search` status, `blog/search`).
- **Credential and secret churn.** `rotate`, `revoke`, `invitations`, `resend`, `auth/mfa/*` and `access/*` writes are cheap per call and expensive in effect (mass invitation, lockout of other users, noise in the audit trail).
- **Pool and queue exhaustion.** Every route that reaches `withTenant` holds one reserved connection and a work-class slot. A loop of valid writes from one principal competes with every other request in the same work class (the queue is bounded by `queueTimeoutMs`, but the cost to others is real).
- **Machine credentials.** A machine credential has no human behind it to notice a runaway loop, and `sync/push` and `sync/pull` are exactly the shape a runaway edge node takes.

Per-IP limiting is the wrong key for this threat. Behind the trusted proxy a whole office, a school or a mobile carrier shares one address, so a per-IP ceiling both punishes bystanders and is trivially escaped by an attacker with one valid credential and many addresses. The principal is the identity that was authorized and is the thing whose volume we want to bound.

**What exists today (ADR-0066).** `checkSharedRateLimit` (`src/lib/security/rate-limit.ts`) is a fixed-window counter in Redis, with the in-process `Map` when Redis is not configured. It fails OPEN by default and has an `onBackendError: "local"` option that falls back to the in-process counter instead (ADR-0186 section 6). It is applied by each route by hand: `checkAuthRateLimit` (per source and per tenant) on the eleven auth surfaces, and ad hoc calls in a few public or webhook handlers (website-engagement intake, telegram webhook, crm-leads lookup, site-search public pages, visitor-analytics collect, seo not-found capture).

**What the factories do today.** `defineTenantRoute`, `defineSelfServiceTenantRoute`, `defineClientCredentialTenantRoute` and `defineSseTenantRoute` (`src/modules/_shared/tenant-route.ts`) resolve the tenant and the token, run `prepare` (body parsing, outside the transaction), open `withTenant`, call `authorizeInTransaction`, and run the handler. None of them has a rate-limit step. The self-service factory has a `beforeTransaction` hook where a route may call a limiter by hand, and `defineTenantRoute` has no such hook. So limiting an authenticated route is opt-in by hand-copying a helper call, which is the copy-paste enforcement that Issue #255 closed for the guard chain.

**The measured gap.** The inventory in Appendix A (its derivation is described there) walks the call graph of every exported handler with the same walker the contract gate uses (`scripts/lib/route-handler-graph.ts`, `reaches` with `RATE_LIMITED`). Of the 467 non-GET handlers under `src/pages/api/v1`, 49 reach a limiter; **417 authenticated write handlers reach none** (248 on `defineTenantRoute`, 2 self-service, 167 with their own auth chain), plus **22 authenticated heavy reads** (reports, exports, projections, search). A recurring review note ("did you add a limiter?") is the only control, and it has not held.

## Decision

### 1. A default limiter inside the route factories

Every authenticated factory route is limited by default. The check is part of the factory, not of the route, so a new route inherits it without anybody remembering it. The limiter does NOT replace `checkAuthRateLimit` on the eleven auth surfaces or the hand-written limiters on public routes; those protect callers with no principal and stay as they are.

The factories covered: `defineTenantRoute`, `defineSelfServiceTenantRoute`, `defineClientCredentialTenantRoute`. `defineSseTenantRoute` already has a per-actor, per-tenant and per-instance connection cap (`progress-sse-route.ts`), so it is out of scope. Handlers that open their own authentication chain (167 write handlers in the inventory) are covered by moving them onto a factory, which `api:tenant-route:check` already ratchets; until then they are listed in the migration plan and the existing ratchet counts them down (Migration plan, step 4).

### 2. Route classes

The class is derived from the request method unless the route declares one, so the 417 existing handlers need no edit to be covered.

| Class             | Chosen by                                                               | What it protects                                                                          |
| ----------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `write`           | Default for `POST`, `PUT`, `PATCH`, `DELETE`                            | Ordinary mutations (create, update, soft delete, restore).                                |
| `sensitive_write` | Declared: `rateClass: "sensitive_write"`                                | Credential, role, grant, MFA, invitation, key rotation and revocation, secret reveal.     |
| `costly_write`    | Declared: `rateClass: "costly_write"`                                   | Anything that sends to or spends at an external provider, or starts an export or a build. |
| `heavy_read`      | Declared: `rateClass: "heavy_read"` (a `GET` is not limited otherwise)  | Reports, exports, projections, search status and failures, reconciliation reads.          |
| `machine_bulk`    | Default for a machine-credential principal on `POST` (replaces `write`) | Sync and integration traffic from a machine credential, which is legitimately bursty.     |

Plain `GET` routes are not limited by default: they are the dominant traffic, cheap, and cacheable, and limiting them by default would generate the most false positives for the least protection. A heavy `GET` opts in by declaring `heavy_read`. A `GET` that is found to be expensive is a one-line change.

### 3. Budgets are named parameters, not literals

One table, one place, each value named and documented, read the way `AUTH_SOURCE_RATE_LIMIT_MAX` is read (the value is parsed in the module, the variable name is written out in full so `config:env:coverage:check` sees it):

| Name                                           | Proposed starting value | Window |
| ---------------------------------------------- | ----------------------- | ------ |
| `DEFAULT_ROUTE_WRITE_RATE_LIMIT_MAX`           | 120                     | 60 s   |
| `DEFAULT_ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX` | 20                      | 60 s   |
| `DEFAULT_ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX`    | 10                      | 60 s   |
| `DEFAULT_ROUTE_HEAVY_READ_RATE_LIMIT_MAX`      | 30                      | 60 s   |
| `DEFAULT_ROUTE_MACHINE_BULK_RATE_LIMIT_MAX`    | 600                     | 60 s   |
| `DEFAULT_ROUTE_RATE_LIMIT_WINDOW_SEC`          | 60                      | n/a    |

Each has an environment override of the same shape (`ROUTE_WRITE_RATE_LIMIT_MAX`, and so on) with a documented default, a floor of 1, and `config:validate` refusing a nonsensical combination (for example a `costly_write` ceiling above the `write` ceiling). These values are **starting points to be replaced by measurement**: section 6 ships the limiter in report-only mode first so the real per-principal distribution is known before any request is refused. A route that needs a different number does not edit the table; it declares an override with a reason (section 7).

### 4. The key: principal and class, not route and not address

The bucket key is `route-default:{tenantId}:{principalKind}:{principalId}:{class}`:

- `principalKind` is `user` (the resolved `tenantUserId`) or `machine` (the machine credential id). It is never the raw token and never the token hash: a rotated session would otherwise reset the allowance, and an attacker holding several sessions of one user would get several buckets.
- `class`, not route. A per-route key multiplies the allowance by the number of routes, which is the mistake ADR-0066's source bucket already avoids ("six routes x the ceiling"). A principal shares one `write` budget across all routes. `costly_write` is the one exception: its key also carries the route's template, because two different provider-costing endpoints are different spending decisions.
- The client address is not part of the key. It is still recorded in the denial log line, for forensics.
- The tenant id is in the key, so one person's allowance in tenant A is separate from tenant B; a platform principal acting across tenants is limited per tenant it acts in.
- Keys use the existing window-in-the-key fixed window (ADR-0066 section A). The IPv6 /64 grouping is irrelevant here (no address in the key).

### 5. Where the check runs

After `authorizeInTransaction` has ALLOWED the request, before the handler, inside the tenant transaction. The reasoning, in order of cost:

1. **Not before authentication.** The principal is unknown, and a bucket keyed by an unverified token would let an unauthenticated caller create unbounded Redis keys or spend a victim's allowance. Unauthenticated floods are the middleware's and the edge's problem.
2. **Not before authorization.** A denied request must not consume budget: a caller probing permissions would burn the allowance of a legitimate principal sharing that key (a stolen session being probed, for instance), and denials are already recorded by the decision log. Counting only allowed requests also means the limiter never changes which permission answer a caller sees (a request that would be denied is denied, not 429).
3. **Before the handler, and before idempotency.** The charge happens before any handler work and before the `Idempotency-Key` store is consulted. A replayed key is still a request, and a loop of replays is exactly the kind of volume this limits. A 429 therefore never records an idempotency row, so a retry after `Retry-After` runs normally.
4. **Before body parsing is NOT possible here, and that is a recorded limit.** `prepare` parses the body outside the transaction before authorization (so the connection is not held for a slow client). A 429 therefore costs one body read. This is bounded by the existing body-size limits and is not worse than the 403 path it sits next to. A later change could add a pre-parse, token-hash-keyed coarse limit; this ADR does not.

Cost of this placement: the Redis round trip happens inside the transaction, holding the reserved connection for up to the limiter's 250 ms command timeout. In the normal case it is one pipelined `SET NX PX` plus `INCR` (a millisecond or less). The alternative (resolve the principal in a separate short transaction before the main one) doubles the connection cost of every write to save that millisecond, and was rejected (Alternatives).

`defineSelfServiceTenantRoute` has no `AccessRequest` and no `authorizeInTransaction` result; its principal is the session's user, resolved from the token. For it the check runs after the session is resolved and `beforeTransaction` has passed, and keys on that user.

### 6. Storage backend and its failure mode

Backend: `checkSharedRateLimit`, so Redis when configured and the in-process map otherwise, with the same multi-instance warning and the same `config:validate` refusal of an N x limit profile (ADR-0066, #1285). No new store, no migration.

The failure mode when Redis is configured but failing is chosen **per class**, because the answer differs:

| Class             | On backend error                                            | Reasoning                                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write`           | `local` (in-process counter)                                | Never "no limit" and never "nobody can write". With N replicas the effective ceiling is N x, which is the honest degraded state and is reported by `security:readiness`.                                                                      |
| `sensitive_write` | `local`                                                     | Same. These are admin actions; a Redis outage must not stop an operator revoking a credential, which is the action you most want to keep working in an incident.                                                                              |
| `heavy_read`      | `local`                                                     | Same.                                                                                                                                                                                                                                         |
| `machine_bulk`    | `local`                                                     | A fail-closed limiter would stop edge sync during a Redis outage; sync is already designed to be retried (ADR-0049 and the sync outbox).                                                                                                      |
| `costly_write`    | **closed**: `503 RATE_LIMIT_UNAVAILABLE` with `Retry-After` | An outage of the limiter must not become an unmetered spend at an external provider. The caller can retry; the cost of waiting is lower than the cost of a runaway send. This is the one place the repo's default (deny) posture is restored. |

Fail-open (`allow`, the ADR-0066 default for login) is not used for any class: login is the path where a limiter outage is attacker-triggerable denial of service on the control plane, and the PostgreSQL lockout is the real brake. Authenticated writes have no such second brake, so "no limit" is the worse failure here than a degraded one. The `costly_write` closed mode needs a small addition to `checkSharedRateLimit` (an `"deny"` value next to `"allow"` and `"local"`), which is the only change to the limiter itself.

### 7. The opt-out: declared on the route, with a reason, gated

A route that must not be limited by default says so in its config, with a reason, exactly as `allowedWhileTenantSuspended` does (ADR-0073):

```ts
rateLimit: {
  optOut: "<why this route must not be limited by default>";
}
```

and a route that needs a different class or number declares it, also with a reason:

```ts
rateLimit: { class: "sensitive_write" }
rateLimit: { class: "write", max: 400, reason: "<why this route needs more than the default>" }
```

Rules, all enforced:

- **A reason is required and non-trivial.** `api:tenant-route:check` (the existing gate in `scripts/tenant-route-factory-check.ts`) gains a rule: an `optOut` or a `max` override without a reason string of at least a stated minimum length, or with a placeholder, fails. The same gate already does this for `allowedWhileTenantSuspended`.
- **The list is a ledger that can only be argued, not silently grown.** The gate keeps a committed, reviewed ledger of opt-out and override routes with their reasons (the same one-directional shape as the `withTenant` allowlist). A new opt-out is a diff to that ledger, visible in review, and a ledger entry whose route no longer opts out fails with an instruction to delete it.
- **A reason is not a host for "later".** "TODO", "temporary" and "legacy" are not reasons. An opt-out that is really a deferral belongs in the migration table, with an issue number.
- Examples of reasons that are real: a route that is itself a limiter-protected public intake with its own per-source budget; a webhook receiver authenticated by an HMAC whose provider retries on any non-2xx (a 429 would amplify retries) and which already has a per-source limiter; an operation that is a security-restoring action which must work during an incident (logout everywhere, revoke own session).

### 8. The 429 contract

- Status `429`, error code `RATE_LIMITED` (the code every existing limiter already returns), message `"Too many requests."`, header `Retry-After: <seconds>` (an integer, from the limiter's `retryAfterSec`), through the existing `fail()` envelope.
- The OpenAPI operation must declare `429` with `Retry-After`. Issue #1385 and #1395 already gate this per handler by following the call graph; because the limiter now lives in the factory, the walker's `RATE_LIMIT_HELPER` pattern must learn the factory call, or the gate would stop demanding `429` on routes that now return it. That change belongs to the implementation and is part of its acceptance (section "Migration plan", step 1).
- Advertisement headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`) are NOT emitted on success. They reveal the budget to an attacker and cost a header on every write; `Retry-After` on refusal is enough for a well-behaved client. Revisit only if a client team needs them.
- `costly_write` fail-closed: `503`, code `RATE_LIMIT_UNAVAILABLE`, `Retry-After: 5`.
- A 429 body never contains the key, the principal id, the class budget or the remaining count.

### 9. Audit and metrics

- **Metric.** A counter `route_rate_limit_decisions_total` with labels `class` and `outcome` (`allowed_report_only`, `refused`, `degraded_local`, `closed_unavailable`), registered in `METRIC_DEFINITIONS` with a privacy note. No tenant, principal or route label: the route template is a static, bounded enum in Astro and would be safe, but a per-principal label is not, and this ADR keeps both out until a need is shown. Per-route data comes from the log line.
- **Log.** One structured log line per refusal, sampled to the first refusal per principal per window (so a loop does not flood the log): class, outcome, route template, `principalKind`, a masked principal reference, the client address, the window. Never the token or its hash.
- **Audit log.** A refusal of a `sensitive_write` or `costly_write` is an audit event (`security.route_rate_limited`), recorded once per principal per window, with the same redaction rules as any audit row. A refusal of a plain `write` is log and metric only: it is high volume and rarely an incident on its own, and writing a row per refusal would turn the limiter into a write amplifier for the audit table.
- **Readiness.** `security:readiness` already reports a configured-but-unreachable Redis. This ADR adds the mode (`report` or `enforce`) to that report.

### 10. Rollout: report-only before enforcement

A mode `ROUTE_RATE_LIMIT_MODE` with values `report` (count and log what WOULD be refused, refuse nothing) and `enforce`. Implementation ships in `report`. The owner promotes a class to `enforce` per class after reading a period of real distributions, and the starting budgets in section 3 are replaced by values derived from them (a budget well above the observed p99.9 of legitimate principals, for example). A stale `report` default is itself a finding: `security:readiness` flags a production profile still in `report` after the date the owner sets.

## Migration plan

Ordered, each step its own PR with its own review. None starts before this ADR is Accepted.

1. **The mechanism, no behavior change.** Add the limiter step to the three factories behind `ROUTE_RATE_LIMIT_MODE=report`; add `"deny"` to `onBackendError`; add the metric and the log line; teach `RATE_LIMIT_HELPER` in `route-handler-graph.ts` about the factory so the `429` contract gate keeps working; add the `rateLimit` config type with `class`/`max`/`reason`/`optOut`. Tests: a budget exhausted returns 429 with `Retry-After` and creates no idempotency row; a denied request does not charge; a machine principal is keyed apart from a user; Redis down gives `local` for `write` and `503` for `costly_write`; `report` mode never refuses.
2. **The gate.** Extend `api:tenant-route:check` with the reason rules and the opt-out ledger (section 7); seed the ledger with the routes the review of Appendix A decides must opt out (expected to be few).
3. **Classification.** Add `rateClass: "sensitive_write"`, `"costly_write"` and `"heavy_read"` to the routes in Appendix A that belong there, in per-module PRs (the same one-module-per-PR rhythm as the factory migration). Add the `429` response to the OpenAPI operations that gain a refusal and regenerate the bundle.
4. **Hand-rolled routes.** The 167 write handlers that open their own authentication chain are not covered by the factory. They are migrated onto `defineTenantRoute` by the existing ratchet (`api:tenant-route:check`), module by module; the ratchet makes the count only go down. A route that cannot migrate yet and is high-risk (a `sensitive_write` or `costly_write` in the appendix) gets an explicit call to a shared `checkRouteRateLimit` helper in the meantime, listed in the ledger with an issue number.
5. **Enforcement.** After a reviewed measurement period, the owner promotes classes to `enforce` one at a time, `costly_write` and `sensitive_write` first.
6. **Documentation.** `docs/awcms/` (security and API conventions), the `awcms-new-endpoint` and `awcms-abac-guard` skills, `.env.example` and the ops documentation gain the budgets, the opt-out rule and the mode flag. A changeset accompanies the implementation PRs, since behavior changes.

## Consequences

**Positive.**

- The default flips: a new authenticated route is limited unless somebody writes down why not, and the reason is reviewed. The 417 existing write handlers stop depending on a reviewer's memory.
- The key is the principal, so the control survives shared addresses, rotating addresses, and a stolen credential used from many hosts.
- Machine credentials get their own class and a ceiling, closing the "runaway edge node" case.
- Report-only first means the numbers come from measurement, and the first release changes no response.
- Costly external actions cannot become unmetered by a limiter outage.

**Negative and risks.**

- **False positives for legitimate bursty clients** (an import tool, a bulk admin action, a sync node catching up). Mitigated by the `machine_bulk` class, report-only first, per-class budgets above the observed distribution, and the reasoned `max` override. A bulk screen that calls one endpoint per row will hit `write`; the right fix is a bulk endpoint or an override, and the report-only data will show which screens need it.
- **A shared budget per class couples unrelated routes.** A principal who fills the `write` budget with one screen's calls is limited on the others for the rest of the window. This is the intended behavior (it bounds the principal) and is also the reason the budgets must come from measurement.
- **One more Redis round trip per write**, inside the transaction. Measured cost is the existing limiter's single pipelined batch; the ceiling is its 250 ms command timeout, applied only when Redis is unhealthy.
- **Fail-closed on `costly_write`** makes a Redis outage visible as 503 on email, WhatsApp and push sends. That is the intended trade, and it is why the class is small and declared.
- **Detection limits of the inventory.** The Appendix A walker is textual (see its limits in `route-handler-graph.ts`): it can miss a limiter reached through a path alias, and it classifies by file text, so the list is a starting point for the per-module review in the migration plan and not a proof.
- **Per-IP protection is not added.** Anonymous floods against authenticated routes are still the middleware's and the edge's job; this ADR bounds what an authenticated principal can do, not what the internet can send.
- **Implementation cost is small and central**: one factory step, one config type, one helper change, one gate rule. The larger cost is the review of the opt-out ledger and the per-module classification PRs.

## Alternatives considered

1. **Reporting and machine-credential routes only** (owner option, not chosen). Limit the `reports/*` reads and the machine routes, leave the rest. Cheapest and least likely to produce a false positive, but it leaves 400+ write handlers, including credential and provider-cost routes, unprotected against a stolen human session, and it keeps "which routes are limited" a hand-maintained list. It would also need the same gate machinery to stay correct. Rejected by the owner for that coverage.
2. **Per-route opt-in** (owner option, not chosen). Each route that wants a limiter calls a helper, or declares a field. This is what exists today in a slightly better dress, and it fails the way it failed: a new route is unlimited until a reviewer notices, and the inventory above is the result. A required field would work (compile error to omit, like `workClass`) but forces a decision on 400+ routes at once for every one of which the answer is "the default". Rejected by the owner.
3. **Per-IP default limit in middleware.** Simple and covers every route including the hand-rolled ones. But the key is wrong for the threat (shared addresses punish bystanders; an attacker with one credential and many addresses is unbounded) and it cannot tell a user from a machine credential. Kept as the unauthenticated floor, not as this control.
4. **Per-route budgets instead of per-class.** More precise, and invites the multiplication ADR-0066 already rejected for the auth source bucket. Only `costly_write` gets the route in its key.
5. **Resolve the principal in a short transaction before the main one, to charge before holding the work-class slot.** Saves holding a connection across one Redis call and doubles the connection and RLS setup cost of every authenticated write. Rejected: the held time is one pipelined round trip.
6. **Fail OPEN everywhere (the ADR-0066 default).** Right for login, where the limiter has a PostgreSQL second brake and an outage is attacker-triggerable. Wrong for authenticated writes that have no second brake. Rejected in favour of `local`, with `closed` for provider spend.
7. **Fail CLOSED everywhere.** Turns a Redis outage into "no admin can write", including the revocation a team needs during an incident. Rejected except for `costly_write`.
8. **Emit `RateLimit-*` headers on every response.** Helpful to client authors; costs a header per request and publishes the budget. Deferred.
9. **A token-bucket or sliding window instead of the fixed window.** Smoother at window edges, and not what ADR-0066 built or tested; the fixed window's boundary burst (up to 2x for an instant) is acceptable for these budgets. Out of scope for this ADR.

## Verification

- **Code tests (implementation PRs).** Each factory returns 429 with `Retry-After` after the budget, and the response contains no principal or budget; a denied request does not charge; a replay with the same `Idempotency-Key` still charges; the key differs by principal kind and by class; `costly_write` fails closed and the others degrade to `local`; `report` mode never refuses and counts; the opt-out gate fails on a missing, empty or placeholder reason and on a ledger entry whose route no longer opts out; `rateClass`/`rateLimit` typos are compile errors.
- **Contract gate.** `tests/openapi-rate-limit-and-idempotency-declared.test.ts` and `scripts/api-contract-policy.ts` still demand `429` on routes the factory limits, which requires the `RATE_LIMIT_HELPER` change in step 1.
- **Inventory.** Appendix A is regenerated by the method below at each classification PR; the count of unlimited authenticated write handlers must only go down, and the opt-out ledger must account for every route that stays unlimited.
- **Docs gates for this change (documents only).** `bun run check:docs`, `bun run check:docs:translation`, `bun run docs:i18n:stamp:check`, `prettier --check` on the changed files.

## Owner decisions

Accepted by the owner on 2026-12-17 (standard choice dialog, the recommended option), recorded on Issue #1993. The questions as they were asked are kept below with their answers.

1. The starting budgets in section 3 (120 / 20 / 10 / 30 / 600 per 60 s): acceptable as starting points for `report` mode, or should another family of values be proposed? **Answer:** accepted as the starting points for `report` mode.
2. Fail-closed on `costly_write` only (section 6), or `local` for every class? **Answer:** fail-closed on `costly_write` only; every other class uses `local`.
3. Audit-log a refusal of `sensitive_write` and `costly_write` (once per principal per window), with plain `write` refusals as log and metric only (section 9)? **Answer:** yes; plain `write` refusals are log and metric only.
4. May the implementation add `"deny"` to `checkSharedRateLimit`'s `onBackendError` (the only change to the limiter itself)? **Answer:** yes.
5. Which date makes a production profile still in `report` mode a readiness finding? **Answer:** 60 days after migration plan step 1 is deployed.

## Amendments

### 2026-12-17: step 1 defers the 429 contract wiring to step 3, with a fence

Owner decision of 2026-12-17. Migration plan step 1 said to teach the 429 contract gates about the factory. Doing that in step 1 would demand `429` on 253 factory-limited operations at once (249 of which lack it in the bundle), although the factory refuses nothing in `report` mode. Step 1 therefore keeps the helper-only `RATE_LIMIT_HELPER` for every gate that decides a 429 requirement, and adds a separate factory-aware pattern used only to COUNT the gap. The 429 declarations move to step 3.

The fence that keeps this safe: `ROUTE_RATE_LIMIT_MODE=enforce` is refused by `config:validate`, and reported as a critical finding by `security:readiness`, while the count of factory-limited operations lacking a `429` is above zero. The count is the committed constant `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` (`src/modules/_shared/route-rate-limit-contract-gap.ts`), cheap to read at runtime; `tests/route-rate-limit-factory-wiring.test.ts` recomputes it from the real bundle and route files and fails when the constant differs in either direction, so it can only be lowered by declaring `429`.

Also recorded: `defineClientCredentialTenantRoute` does not charge in step 1 (it has no authenticated principal at charge time, section 5); step 2 gives it a reasoned opt-out.

Two more recorded points: the runtime clamps `enforce` to `report` (one structured error per process) while the gap is above zero, so a deploy that skips `config:validate` still cannot enforce; and in step 1 a person has one allowance per class on `defineTenantRoute` (keyed by tenant user id) and another on `defineSelfServiceTenantRoute` (keyed by identity id), so the effective allowance is doubled per person until the keys are unified.

### 2026-12-17: step 2 opts out the three self-service security-restoring routes

Owner decision of 2026-12-17 (standard choice dialog, recommended option). `POST /api/v1/auth/sessions/end-everywhere`, `POST /api/v1/auth/sessions/revoke-all` and `DELETE /api/v1/auth/sessions/{id}` carry a reasoned opt-out in the step 2 ledger. They are security-restoring actions that must work during an incident, and the default principal key for a self-service route is the identity, which a victim shares with an attacker holding a stolen session: under `enforce`, a per-identity write budget would let the attacker exhaust it and keep the victim from ending the attacker's session. The routes stay behind session authentication. `POST /api/v1/auth/session-handoff/redeem` is the fourth ledger entry (no authenticated principal at charge time, section 5).

### 2026-12-17: step 3 declares the 429 on every limited operation and lifts the fence

Step 3 of the migration plan, with the owner's earlier decision that the `429` declarations wait for this step behind the fence. Every operation a limiter can refuse now declares `429`: the 249 factory-limited operations that lacked it reference the shared `components.responses.RateLimited` (code `RATE_LIMITED`, header `Retry-After`), and the committed `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` is `0`, which opens the `enforce` fence (`config:validate` and `security:readiness` accept `ROUTE_RATE_LIMIT_MODE=enforce`; the runtime no longer clamps it). Turning `enforce` on remains the owner's step 5 decision after the measurement period; step 3 only removes the contract reason that forbade it.

How the list is derived, so it is computed and not maintained by hand: `scripts/lib/route-handler-graph.ts` maps every exported route method to its OpenAPI operation (`discoverRouteHandlers`) and decides whether a limiter can refuse it with `FACTORY_RATE_LIMITED` (a helper in the call graph, or a charging route factory that does not opt out, where a `GET` counts only when it declares a class). That pattern now decides the `429` requirement everywhere: the whole-bundle sweep (`tests/openapi-rate-limit-and-idempotency-declared.test.ts`), `api:contract:policy:check` for new operations, and the recomputation in `tests/route-rate-limit-factory-wiring.test.ts` that must equal the committed constant in both directions and now prints the offenders. A new factory route without `429` therefore fails CI instead of re-opening the fence silently.

Classification. A first, conservative pass declares `rateLimit: { class: "sensitive_write" }` on 29 routes at first (credential, grant, group membership, invitation, key rotation and revocation, secret reveal, tenant suspend and restore, registration approval) and `rateLimit: { class: "costly_write" }` on 8 (queued sends to a provider, subject exports, projection and balance rebuilds). A `costly_write` route fails closed, so its operation must also declare `503`: 4 of the 8 gain the shared `components.responses.RateLimitUnavailable` (code `RATE_LIMIT_UNAVAILABLE`, header `Retry-After`) and the 4 that already declared a `503` for other codes gain its `Retry-After` header; a new test pins "costly_write declares 503". Three helper-limited operations (`POST /api/v1/auth/session-handoff/issue`, `PATCH /api/v1/auth/profile`, `POST /api/v1/auth/preferences`) now actually send `Retry-After` on their own 429 and declare it (the first references `RateLimited` instead of `RateLimitedNoRetryAfter`). Operations with a domain 429 (`HOLD_LIMIT_EXCEEDED`, `TOO_MANY_PENDING`) keep their declaration unchanged. The class is a reviewed starting point, not a proof: the budgets only bind in `enforce`, and the remaining routes keep the method default (`write`).

Deferred inside step 3: `heavy_read` is declared on no `GET` yet (each declaration adds a `429` obligation to an operation that has none, and the 22 candidates of Appendix A need the per-module read of their cost); routes classified by the first pass are listed by the grep `rateLimit: { class:` and are revisited per module with the measured distributions from `report` mode.

### 2026-12-17: step 3 moves the revoke and containment routes to the `write` class (owner decision)

Owner decision of 2026-12-17 (standard choice dialog, recommended option). The first classification pass put 13 revoke and containment routes in `sensitive_write`: revoke all sessions of a user, revoke a machine credential, suspend a tenant, revoke a delegated grant, end a partner engagement, revoke an email webhook callback, a Telegram binding, a Telegram bot, a website source, a channel connection, disconnect a channel account, revoke a worker enrollment challenge, revoke an invitation. They now carry no declaration, so the method default `write` (120 per minute) applies (`POST` and `DELETE` resolve to `write`). Reason: security-restoring actions must not share a 20 per minute budget with grants, invitations and credential issue, or an operator revoking in bulk during an incident is blocked, and an attacker with a stolen admin session could drain that budget through invitations. Grant, issue, rotate and reveal routes stay `sensitive_write` (16 routes). The `429` declarations stay, since `write` is still limited.

Step 5 items recorded (measure before `enforce`): the `costly_write` fail-closed `503` and its 10 per minute budget for human outbound replies (Telegram engagement messages and consent prompts, social publishing retry) must be measured against real distributions before promotion; and four `costly_write` operations (those two Telegram routes, social publishing job retry, lead subject export) keep a pre-existing `503` description that does not name `RATE_LIMIT_UNAVAILABLE` (existing strings are frozen), so their contract describes the code only through the added `Retry-After` header and this ADR.

### 2026-12-17: step 4 wave 1 moves 13 hand-rolled write handlers onto the factories and adds `checkRouteRateLimit`

Step 4 of the migration plan, first wave. Derivation of the list, computed and not maintained by hand: the same walker as Appendix A (`discoverRouteHandlers`), keeping non-`GET` handlers of route files that call `withTenant`/`withTenantOrThrow` and do not use a route factory; the ratchet itself (`api:tenant-route:check`) counts the same property per file. At the start of the wave that is 169 write handlers (the 167 of the Context counted before later migrations and additions); after it, 156. The files on the ratchet go from 204 to 192.

The wave, chosen as one coherent unit: the high-risk hand-rolled routes whose class the ADR already defines (a build, an export, an outbound send, a second factor, a credential), plus the modules that were cheapest to move because their handlers open a single tenant transaction. Migrated onto `defineTenantRoute` with the same permission checks, ABAC, idempotency, audit rows, error codes, status codes and envelopes: `reports` (create scheduled export, disable scheduled export, projection rebuild, rebuild cancel, reconcile), `site-search` (index rebuild, index reconcile, settings update), `email` announcements (bulk-capable send), `auth/mfa/admin/reset`, and `auth/sso-providers` (create, update, delete). Classes: `costly_write` for projection rebuild, site-search index rebuild and the announcement send; `sensitive_write` for the MFA administrative reset and for SSO provider create and update (it stores a client secret); everything else keeps the method default `write`, including the two cancel and delete routes (containment, per the 2026-12-17 owner decision) and the two reconcile routes (bounded, not a build). So `sensitive_write` is now 19 routes and `costly_write` 12, counting the helper route below.

What moved in behavior, all in the direction the ADR already prescribes for the factories: on `main` only the `413` for an oversize body (and the SSO provider update's `400`) came before the permission check; those are now held until after it, so a caller with no permission gets `403` and not a schema-revealing answer (the SSO provider create and the MFA reset already answered their `400` after the permission check); the MFA reset read its body with an unbounded `request.json()` and now reads it with `readJsonBody`, which `api:body-limit:check` requires; and the authorization call now also carries the client address and the shared read cache, as on every factory route. The four `GET` handlers in the migrated files (scheduled exports list, site-search settings, SSO providers list and one) moved with them and are not limited (no class declared); their parity differences are the same as above (client address and read cache on the authorization call).

A route that cannot move yet and is high-risk calls the shared helper. `checkRouteRateLimit` (`src/modules/_shared/route-rate-limit.ts`) is `chargeFactoryRouteRateLimit` with the principal taken from the ALLOWED decision (`principalFromAuth`, now also used by the factory): one charging path, one set of budgets, one mode switch, one refusal shape. `POST /api/v1/reports/exports/trigger` is the one user in this wave: it writes the export file between two tenant transactions, which `defineTenantRoute` does not express, so it charges `costly_write` inside the first transaction, after the permission decision and before the held input refusal and the idempotency lookup, exactly where the factory charges. It is listed in the committed `ROUTE_RATE_LIMIT_HELPER_LEDGER` with issue #1993 and a reason; `api:tenant-route:check` fails in both directions (a call not in the ledger, an entry whose call is gone). The contract gates learned the helper: `checkRouteRateLimit` is in `RATE_LIMIT_HELPER` (so the operation must declare `429`, and the test pinning the helper names against the exported `check*RateLimit` functions keeps holding), and a helper call that declares `costly_write` must also declare `503`.

Contract: the 14 operations that newly reach a limiter reference the shared `RateLimited` response, and the 4 `costly_write` operations also declare `503` (the shared `RateLimitUnavailable`, or its `Retry-After` header on the announcement's existing `503 KEY_RING_UNAVAILABLE`, whose strings are unchanged). One limit of the detection was found and closed in this wave: the call-graph pattern that recognizes a factory route (`FACTORY_RATE_LIMIT_CALL`) used to read a generic argument without a call, a nested generic, an arrow or a comment, so a route such as `defineTenantRoute<Record<string, never>>(` or a self-service PATCH with a comment inside its generic read as unlimited. The pattern now only requires `defineTenantRoute` or `defineSelfServiceTenantRoute` followed by `<` or `(`, which cannot under-match, and `tests/route-rate-limit-factory-wiring.test.ts` lexes every route file and fails if any such call is not matched. The routes newly recognized were `GET` routes (not limited without a declared class) and one route already limited through a helper, so the count of undeclared `429` operations stays `0`.

A migration must preserve what the old handler did NOT pass. The SSO provider handlers on `main` gave `authorizeInTransaction` no client address, so `isMachineCredentialWriteRefused` refused every machine credential on these writes; the factory passes the client address, which would admit a write-class credential inside its CIDR and let a leaked credential install an attacker's identity provider (audit M-1, owner decision 2026-12-17). The create, update and delete handlers therefore refuse `auth.context.viaMachineCredential` explicitly with `403 ACCESS_DENIED` (the guard's own read-only sentence), and an integration test pins it, together with the MFA reset (which a machine credential cannot perform because the action is outside the write ceiling). The same pattern exists on other factory routes (invitations, user groups, partners, machine credential creation); a structural gate for it is tracked in a separate issue. Also recorded: the MFA reset takes its step-up and session-expiry clock when it checks them, not at request start (audit L-1), and the rate-limit charge precedes the step-up check by design (section 5; audit L-2), so a request refused for a missing step-up has spent one unit of the budget.

Acknowledged: on the announcement send, a bulk target (a role or the whole tenant) runs a second `authorizeInTransaction` after the `costly_write` charge, so a request denied by that second check has already spent one unit of the budget. The first check, which every request passes, precedes the charge.

Remaining for step 4: 156 hand-rolled write handlers in the same inventory (blog 31, auth 12, workflows 13, seo 11, email 9, access 8, tenant 8, and 17 other modules), plus the one helper-limited route. The class of those not yet reviewed is decided module by module, as in this wave; none is decided by the helper.

### 2026-12-17: step 4 wave 2 moves 18 more hand-rolled write handlers onto the factories and closes two wave 1 machine-credential gaps

Step 4 of the migration plan, second wave, derived the same way as wave 1 (computed with `discoverRouteHandlers`, non-`GET` handlers of route files that call `withTenant`/`withTenantOrThrow` and use no route factory; the ratchet counts the same property per file). Before: 156 write handlers plus the one helper-limited route; after: 138 plus the same route. The files on the ratchet go from 192 to 175.

The wave: the whole `email` module (it was the cheapest to move and the most costly in aggregate, nine handlers on single-transaction paths), and the sensitive or costly routes that were left in other modules. Migrated onto `defineTenantRoute` with the same permission checks, ABAC, idempotency, audit rows, error codes, status codes and envelopes: `email` (template create, update, delete, restore and preview; announcement preview; suppression create and delete; message cancel), `data-lifecycle` (on-demand dry run, legal hold release), `analytics` (settings update, retention purge), `tenant/modules` (enable, disable, settings update), tenant settings update, and the module health check. The six `GET` handlers in the migrated files moved with them and are not limited. Classes: `sensitive_write` for the legal hold release (it lifts a retention freeze) and the retention purge (irreversible deletion); everything else keeps the method default `write`, including the message cancel (containment, per the 2026-12-17 owner decision) and the two preview routes (a dry run that reads and renders, not a send). The module health check stays `write` (its work is local: the provider health signal is `not_applicable` today). The tenant module enable and disable stay `write`: disable is containment (same family as the 2026-12-17 owner decision) and enable grants no access. So `sensitive_write` is now 21 routes and `costly_write` stays 12, counting the helper route.

Not moved, and why. `POST /api/v1/data-lifecycle/legal-holds` catches an error thrown by the transaction (a lock timeout) OUTSIDE the transaction to answer `503 Retry-After`; the factory has no place for a catch around the whole transaction, so it stays hand-rolled until it has one. The three `domain-events` routes decide access through `authorizeOutboxReader` (a confined-caller refusal fused to the permission decision, ADR-0183), not through the factory's own `authorizeInTransaction` call, so moving them would change the decision-log rows; they wait for a factory option. `auth/mfa/recovery-codes/regenerate` is untouched (its class is an open question), and so are the files of the open ADR-0191 work.

Machine credentials, per route, because the lesson of wave 1 applies to every move. A hand-rolled handler that gave `authorizeInTransaction` no client address had every write-class machine credential refused by accident (`isMachineCredentialWriteRefused` fails closed on an unknown address); the factory passes the address. The ADR-0092 ceiling is the `create` and `update` actions only, so only a route whose guard uses one of them is exposed: template create and update, announcement preview, suppression create, analytics settings update, tenant settings update and module settings update (seven routes). Each now calls `refuseMachineWrite(auth)` (`src/modules/_shared/machine-write-refusal.ts`: `403 ACCESS_DENIED` with the guard's own read-only sentence), so the final answer is the same. Limits of a handler-level refusal: the decision log records `allow` before the handler refuses, the limiter has already charged the request, and the message is the read-only sentence rather than the write-class one; a guard-level refusal is the planned follow-up (separate PR). They are routes that change what the tenant sends, shows or does, so admitting a leaked credential was never the intent; none was opened. Every other migrated write route has a guard action outside the ceiling (`delete`, `restore`, `cancel`, `release`, `purge`, `enable`, `disable`, `analyze`, `check`), which the guard refuses with or without an address, so nothing changed for them; the two preview-style reads (`read`) admit a read credential on both paths. An integration test per refused route sends a write credential inside its CIDR and expects `403`, and a control with a session caller expects success; removing the refusal makes it fail.

The same audit found the gap in two wave 1 routes that the wave 1 audit had not covered: `POST /api/v1/email/announcements` (a bulk-capable mail send, guard action `create`) and `PUT /api/v1/site-search/settings` (`update`) admitted a write-class credential inside its CIDR after the move. Both now refuse it, with the same test. The structural gate for this pattern stays tracked separately.

Also preserved, not changed: the shared read cache and the client address on the authorization call (the only differences a factory introduces there), the request-start clock (`now`) which main also took before opening the transaction, and the order of input validation against the permission check, which is the factory's (held until after the permission answer, as in wave 1). On the legal hold release, the permission answer, the `Idempotency-Key` answer, the JSON answer and the replay now come in that order inside the handler, as they did on main.

Contract: the 18 newly limited operations reference the shared `RateLimited`. Existing strings are unchanged (additive only).

Remaining for step 4: 138 hand-rolled write handlers in the same inventory (blog 31, workflows 13, auth 12, seo 11, access 8, theming 6, sync 6, roles 6, news-portal 6, identity 6, tenant 5, comments 5, and 23 in 9 smaller modules), plus the one helper-limited route.

### 2026-12-17: the machine-credential posture is decided inside the access guard, and every factory route declares one (Issue #2184)

Owner decision of 2026-12-17 on the wave 1 and wave 2 audits, and the gate the wave 2 amendment called "tracked separately". It lands before step 4 wave 3.

The problem. The route factory passes the caller's client address to the access guard; a hand-rolled route usually passed none, and `isMachineCredentialWriteRefused` fails closed on an unknown address, so such a route refused every write-class machine credential (ADR-0092) by accident. After a move onto the factory the same credential, inside its CIDR, is admitted for the `create` and `update` actions. Waves 1 and 2 kept the old answer with a handler-level `refuseMachineWrite`; that refusal runs after the guard has decided, so the decision log recorded an `allow`, the limiter had already charged, and the message was not the guard's own. Each later migration also depended on someone remembering the call.

What changed.

1. **One option, evaluated at the guard.** `defineTenantRoute` takes `machineWrite: "refuse" | { admit: "<reason>" }` and forwards it to `authorizeInTransaction`, where the check sits in the machine-credential gate of ADR-0092 (above the permission lookup, in the same `if`).
   - `"refuse"` means no machine credential at all on the route: the guard refuses it for every action, `read` included, whatever the credential's class, CIDR and grants. That closes the any-of array and the function form of `authorize` when a candidate resolves to `read` next to a write. The refusal is a DENY row in the decision log with the existing `machine_credential_write_forbidden` sentinel and the credential's id (a read-only credential refused on a non-read action keeps its own `machine_credential_readonly`), the answer is `403 ACCESS_DENIED`, and it is decided before the rate limiter, so nothing is charged. A held `prepare` refusal comes after the guard, so an invalid body from such a credential answers `403`, not `400`.
   - `{ admit: "<reason>" }` refuses nothing by the posture; the reason is reviewed text.
   - A route that declares neither gets `"refuse-write"` from the factory: every action but `read` is refused for a machine credential. Beyond `read`, the ADR-0092 gate already refuses everything outside `create` and `update`, and the gate below requires every route whose guard can be one of those two to declare, so the default changes no existing route; it only closes a future one that forgets. A hand-written `authorizeInTransaction` call that passes nothing gets the ADR-0092 gate alone, as before.
   - `defineSelfServiceTenantRoute`, the client-credential factory and the SSE factory have no guard of this kind and do not take the option.
2. **The function form of `authorize`.** It needs a prepared body, so when `prepare` refused it used to return the held refusal before any guard ran: a `400` that describes the schema and no decision-log row. A function-form route that declares `"refuse"` must now also name `authorizeUnprepared`, the guard a refused-body request from a machine credential is decided on (enforced when the route is defined). For such a credential the factory evaluates that guard and answers its `403` with a deny row; any other caller still gets the held refusal as before.
3. **The handler-level refusals are gone.** `src/modules/_shared/machine-write-refusal.ts` (`refuseMachineWrite`) is deleted and the routes that called it, or that checked `viaMachineCredential` inline, declare `machineWrite: "refuse"`. The outward answer is the same `403 ACCESS_DENIED`; the sentence is now the guard's write-class one for a write-class credential.
4. **A gate, in both directions.** `api:tenant-route:check` (lexer-based, `scripts/lib/machine-write-posture-gate.ts`) reads every `defineTenantRoute` call under `src`.
   - A route whose guard can be `create` or `update` (the live `MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS`, not a copy) must declare `"refuse"` or `{ admit: "<reason>" }`, with a reason that passes the same rules as a rate limit opt-out reason.
   - A guard the gate cannot resolve (a function, an unknown import, a name defined twice) counts as a possible write and must declare. An `admit` on a route whose guards are all known and none is a write fails as needless.
   - Any use of `defineTenantRoute` that is not a direct call fails: an alias import, a namespace import or member access, an assignment, a re-export, `export *` or a dynamic import of the factory module. A spread, a non-literal config, a malformed or repeated `machineWrite` fails closed.
   - Guards are resolved through the literal guard constants that `access:permissions:enforcement:check` already requires, including member paths.

Declarations. Every factory route whose guard can be `create` or `update` declares a posture. Administrative routes refuse write-class machine credentials (owner decision of 2026-12-17). Routes that are plain business data for integrations state that in their `admit` reason. Routes whose handler already refuses every machine credential with the documented `INTERACTIVE_SESSION_REQUIRED` keep that answer and state it in their `admit` reason; moving it into the guard would change a documented error code and is left to the owner. The two routes whose guard is a function of the body, `POST /api/v1/omes/operations` and `PATCH /api/v1/partners/{partnerTenantId}/status`, declare `"refuse"` explicitly and name `authorizeUnprepared`: their guards resolve to `read` or to actions outside the ADR-0092 ceiling, so the declaration states what the guard already did for those actions and, as `"refuse"` covers `read`, also refuses a read-mapped operation for a machine credential.

Verification. `tests/machine-write-posture.test.ts` (the rule and the default, its position in the guard, the factory option and the definition-time check, the gate in both directions including every non-direct spelling, the real tree) and `tests/integration/machine-write-posture.integration.test.ts` (a write-class credential inside its CIDR on every route that declares `"refuse"` gets `403`, a deny row with the sentinel and no allow row; an invalid body answers `403`, also on a function-form route; a read-mapped operation on a `"refuse"` route is refused while an undeclared route still reads; a budget of one is not spent by three refusals; a person and an `admit` route are unaffected). The integration tests fail without the factory forwarding the option, without the unprepared guard, and without `"refuse"` covering `read`.

Limits. Routes that refuse machine credentials only in the handler keep an `INTERACTIVE_SESSION_REQUIRED` answer that depends on that handler, not on the guard. Hand-rolled routes (the migration queue of step 4) are not covered by this gate until they move onto the factory. A handler that makes a further `authorizeInTransaction` call with a `clientIp` must pass the posture itself.

### 2026-12-18: step 4 wave 3a moves the access-control family (22 hand-rolled write handlers) onto the factories

Step 4, third wave, first half: the route files of the access-control family under `src/pages/api/v1/{access,roles,users,abac,identity}` that opened their own tenant transaction. Twenty-two files move onto `defineTenantRoute`, each with the permission checks, idempotency, audit rows and response shapes of main (the nine read handlers in those files move with them and are not charged). The ratchet goes from 175 to 153 files. Measured on the tree after the move: 115 hand-rolled write handlers remain (blog 31, workflows 13, auth 12, seo 11, sync 6, news-portal 6, theming 6, tenant 5, comments 5, and 20 in 8 smaller modules).

Classes. Revocation and containment are `write` (owner decision on #2173); a route that confers a grant, or can lift a restriction, is `sensitive_write`.

| Class             | Handlers                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sensitive_write` | role assignment (POST), role permission grant (POST), role restore (POST), business-scope assignment create (POST), SoD exception approve (POST), ABAC policy update (PATCH), access policy update (PUT), access policy disable (POST)                                                                                                        |
| `write`           | role assignment removal (DELETE), role create, rename and soft delete, role permission revoke, user update (PATCH, activate and deactivate share one handler, so the containment budget applies), ABAC and access policy create, access policy enable and simulate, business-scope assignment revoke, SoD exception create, reject and revoke |

Machine credentials. Every migrated non-read handler declares `machineWrite: "refuse"` (issue #2184), including those whose guard action (`configure`, `assign`, `revoke`, `approve`, `reject`, `analyze`) the ADR-0092 ceiling already refused, so the refusal is stated at the guard and the decision log records the write-forbidden sentinel. The two `create` routes (business-scope assignment and exception) are the ones a write-class credential inside its CIDR would have been admitted to had they been left to the default posture of a route that declares `{ admit }`; an integration test pins the refusal there. The read handlers declare nothing, so a read-only credential keeps reading what it read before. No handler needs `authorizeUnprepared` (every guard is a static constant).

Differences from main, all deliberate or inherent to the factory.

1. Input validation, the body size answer, a missing path id and a malformed query value on the moved routes now come after the permission answer (held by `prepare`, or in the handler for a query), as in earlier waves. An unauthorized caller gets `403` and a decision-log row instead of a `400` or `413` that preceded the check.
2. Policy cache. Six policy write routes refreshed the local policy cache after their transaction committed; the factory has no after-commit seam, so they now call `invalidatePolicyCache` in the handler just before the factory commits. The cache is checked against the database version on every use (issue #1482), so this is a local optimization with the same visible result, not a correctness dependency; a rolled-back write leaves the cache refreshed one request early at worst.
3. The idempotent routes (role assignment, business-scope assignment, exception approve) keep their order: permission, `Idempotency-Key`, validation, replay or execute. The self-assignment and granter-bound refusals of ADR-0191 are still caught inside the transaction and answered `409`, so the audit rows recorded before the refusal still commit; the tests send a self-assignment and count the row.

Left hand-rolled, with the reason: `POST /api/v1/access/evaluate` has no permission guard (a caller asks about their own access through `resolveTenantContext`, an existing chokepoint exemption). `defineSelfServiceTenantRoute` would add the suspended-tenant refusal and change its machine-credential behavior, so a move would not preserve behavior; it stays on the ratchet.

Contract: the 22 newly limited operations reference the shared `RateLimited` (additive 429 only; no other response changes).

### 2026-12-20: step 4 wave 3b moves the news-portal admin routes (6 hand-rolled write handlers) onto the factories

Step 4, third wave, second half, kept small on purpose: the four route files under `src/pages/api/v1/news-portal/{ad-placements,homepage-sections}` (collection and item routes) that opened their own tenant transaction. They move onto `defineTenantRoute` with the same permission check (`blog_content` / `ad_placements` and `homepage_sections`, action `configure`), audit rows, reference validation, edge-cache purge enqueue, error codes and response shapes. The two read handlers (list) move with them and are not charged. The ratchet goes from 153 to 149 files; measured on the tree after the move, 109 hand-rolled write handlers remain (blog 31, workflows 13, auth 12, seo 11, sync 6, theming 6, tenant 5, comments 5, and 20 in 8 smaller modules). The module has none left on the ledger; `ad-placements/active` and `homepage-sections/composed` are public reads and were never on it.

Classes. All six writes keep the method default `write`: they arrange what public pages show (homepage sections, ad slots), confer no access, send nothing and build nothing, and the two deletes are containment (owner decision of 2026-12-17). No `costly_write` or `sensitive_write` route is added, so those counts stay 12 and 21.

Machine credentials. The guard action is `configure`, which the ADR-0092 ceiling already refuses, so nothing changes for a credential; each write route still declares `machineWrite: "refuse"`, as wave 3a did, so the refusal is stated at the guard and recorded with the write-forbidden sentinel. The read handlers declare nothing.

Differences from main, all the factory's. The body size answer, input validation and a missing path id now come after the permission answer (held by `prepare`, or checked in the handler), as in earlier waves: an unauthorized caller gets `403` and a decision-log row instead of a `400` or `413` that preceded the check. Everything else (order of reference validation, the savepoint around the homepage section key conflict, the audit and purge writes inside the transaction) is unchanged.

Contract: the six newly limited operations reference the shared `RateLimited` (additive 429 only). Evidence: `tests/route-rate-limit-step4-wave3b.test.ts` (source-level, DB-free) pins the limiter reach, the class, the posture, the absence of `withTenant` and the ledger removal.

### 2026-12-21: step 4 wave 3c moves the theming admin routes (6 hand-rolled write handlers) onto the factories

Step 4, third wave, third part, again one small module: the seven route files under `src/pages/api/v1/theming` (draft, publish, retire, rollback, preview, validate and the overview read) that opened their own tenant transaction. They move onto `defineTenantRoute` with the same permission checks (`theming` / `config`, `version`, `preview`), idempotency scopes and replay, audit rows, edge-cache purge enqueues, error codes and response shapes. The overview read also stops running its three queries concurrently on the one reserved transaction connection (the factory's documented contract); the results are identical. The ratchet goes from 149 to 142 files; 103 hand-rolled write handlers remain (blog 31, workflows 13, auth 12, seo 11, sync 6, tenant 5, comments 5, and 20 in 8 smaller modules).

Classes. All six writes keep the method default `write`: theming selects a look for public pages, confers no access, sends nothing and builds nothing. Retire is containment and rollback is recovery (owner decision of 2026-12-17), and publish only moves the active pointer to an immutable version the same operator already drafted. `validate` is a read-only dry run reached by `POST`, so it takes the method default as well. No `costly_write` or `sensitive_write` route is added, so those counts stay 12 and 21.

Machine credentials. The five writes with a stateful guard (`update`, `publish`, `archive`, `restore`, `create`) declare `machineWrite: "refuse"`: a write-class credential is refused at the access guard with the ADR-0092 sentinel, which `create` and `update` required and the other three state at the guard as waves 3a and 3b did. `validate` (guard `read`) and the overview read declare nothing.

Differences from main, all the factory's. The body size answer moves from before the permission answer to after it (held by `prepare`), as in earlier waves; the `Idempotency-Key` check already came after it and still does. The idempotency lookup, the audit and purge writes and the saved response are untouched, and a request the limiter refuses stores no idempotency row.

Contract: the six newly limited operations reference the shared `RateLimited` (additive 429 only). Evidence: `tests/route-rate-limit-step4-wave3c.test.ts` (source-level, DB-free) pins the limiter reach, the class, the posture, the absence of `withTenant` and the ledger removal; `tests/integration/route-rate-limit-step4-wave3c.integration.test.ts` drives the real handlers (machine refusal with a deny row and nothing written, permission before refusal, the idempotency required/replay/conflict contract, the default budget, report mode).

### 2026-12-30: step 4 wave 4 moves the SEO admin routes (11 hand-rolled write handlers) onto the factories

Step 4, fourth wave, one module: the ten route files under `src/pages/api/v1/seo` (defaults, redirect rules and their lifecycle, validate, import, URL-change capture, redirect settings, and the 404 observations) that opened their own tenant transaction. They move onto `defineTenantRoute` with the same permission checks (`seo_distribution` / `config`, `redirect`, `not_found`), idempotency scopes and replay, audit rows, edge-cache purge enqueue, error codes and response shapes. The five read handlers in those files move with them and are not charged. The ratchet goes from 142 to 132 files; 92 hand-rolled write handlers remain (blog 31, workflows 13, auth 12, sync 6, tenant 5, comments 5, and 20 in 8 smaller modules).

Classes. All eleven writes keep the method default `write`: redirect and discovery settings arrange how public pages are found, confer no access, send nothing to a provider and start no build. The import is bounded at 200 rules and writes only local rows. The `purge` action of the lifecycle route is irreversible for one soft-deleted rule; it shares its route with four reversible actions and a class is declared per route, so it stays `write`. No `costly_write` or `sensitive_write` route is added, so those counts stay 12 and 21.

Machine credentials. The ten stateful writes declare `machineWrite: "refuse"`. The hand-rolled openings passed no client address, so a write-class credential was already refused on all of them; the declaration keeps that answer after the move and records it at the guard. This includes the import and the URL-change capture, which are shaped for integrations but never admitted a machine credential; admitting one would be a new decision. `validate` (guard `read`) and the read handlers declare nothing.

Differences from main, all the factory's. The body size answer, input validation, an invalid id and a malformed cursor now come after the permission answer (held by `prepare`): an unauthorized caller gets `403` and a decision-log row instead of a `400` or `413` that preceded the check. One route keeps its old order. The lifecycle guard is a function of the body (`purge` needs `redirect.delete`, the rest `redirect.update`), so it uses the function form of `authorize`: a refused input is answered before authorization, as on main, and the route stays in the authorization-first debt ledger, because authorizing a guessed action or the union of both is a product decision. It names `authorizeUnprepared` (`redirect.update`), so a machine credential with a refused body now gets `403` and a deny row instead of the `400`.

Contract: the eleven newly limited operations reference the shared `RateLimited` (additive 429 only). Evidence: `tests/route-rate-limit-step4-wave4.test.ts` (source-level, DB-free) and `tests/integration/route-rate-limit-step4-wave4.integration.test.ts` (the real handlers).

### 2026-12-31: step 4 wave 5 moves the comment moderation, office and profile routes (13 hand-rolled write handlers) onto the factories

Step 4, fifth wave, three small modules: the 14 route files under `src/pages/api/v1/comments/admin` (queue, settings, moderate, bulk moderate, archive, restore), `offices` and `profiles` that opened their own tenant transaction. They move onto `defineTenantRoute` with the same permission checks (`comments` / `moderation` and `settings`, `tenant_admin` / `office_management`, `profile_identity` / `profile_management`), idempotency scopes and replay, audit rows, soft-delete and restore behavior, savepoint-guarded conflict answers, masked profile projection, error codes and response shapes. The eight read handlers move with them and are not charged. The ratchet goes from 132 to 118 files; 79 hand-rolled write handlers remain (blog 31, workflows 13, auth 12, sync 6, tenant 5, and 12 in 5 smaller modules).

Classes. All thirteen writes keep the method default `write`: none confers a role or a grant, stores a credential, sends to a provider or starts a build. Adding a profile identifier stores personal data, not a credential, so it is not `sensitive_write`. No `costly_write` or `sensitive_write` route is added, so those counts stay 12 and 21.

Machine credentials. All thirteen writes declare `machineWrite: "refuse"`. The hand-rolled openings passed no client address, so a write-class credential was already refused for `create` and `update`, and the ADR-0092 ceiling refuses the other actions; a read-only credential is refused for every one of them. The declaration keeps those answers, with the same sentinels, and states them at the guard. The read handlers declare nothing, and a read was never subject to the address condition, so it behaves as before.

Differences from main, all the factory's. On the routes with a static guard, the body size answer, the unstorable text refusal, the office delete reason, a malformed office cursor, the profile list `type` and `limit` and the resolve query now come after the permission answer (held by `prepare`): an unauthorized caller gets `403` and a decision-log row instead of a `400` or `413` that preceded the check. The request clock is taken before the body is read instead of after it. Two routes keep their old order: the guard of `moderate` and `bulk-moderate` is a function of the body (`approve` needs `moderation.approve`, `reject` and `spam` need `moderation.reject`), so they use the function form of `authorize`, a refused input is answered before authorization as on main, and both stay in the authorization-first debt ledger. Both name `authorizeUnprepared` (`moderation.reject`), so a machine credential with a refused input now gets `403` and a deny row instead of the `400` or `413`.

Contract: the thirteen newly limited operations reference the shared `RateLimited` (additive 429 only). The paths that existed before the modular OpenAPI split are acknowledged in the frozen-contract test, as in earlier waves. Evidence: `tests/route-rate-limit-step4-wave5.test.ts` (source-level, DB-free) and `tests/integration/route-rate-limit-step4-wave5.integration.test.ts` (the real handlers).

### 2027-01-02: step 4 wave 6 moves the workflow routes onto the factories and limits the two task-decision routes with the helper

Step 4, sixth wave, one module: 12 of the 14 route files under `src/pages/api/v1/workflows` (definitions and their lifecycle, delegations, instance read and cancel, task inbox and reassign) move onto `defineTenantRoute` with the same permission checks (`workflow` / `definition`, `delegation`, `approval`, `recovery`), idempotency scopes, hashes and replay, audit rows, soft delete, error codes and response shapes. The read handlers in those files move with them and are not charged. The two task routes `decisions` and `force-decision` stay hand-rolled: their guard reads the task row inside the transaction before it decides (the self-approval denial needs the requester id), which the factory cannot express. They call `checkRouteRateLimit` after the permission decision and before the idempotency lookup, and are in the helper ledger under #1993. The ratchet goes from 118 to 106 files; 66 hand-rolled write handlers without a limiter remain (blog 31, auth 12, sync 6, tenant 5, and 12 in 5 smaller modules), plus three helper-limited routes.

Classes. Delegation create (it gives another person the delegator's standing), task reassign (it moves the approval seat) and force-decision (it bypasses quorum) are `sensitive_write`, by the wave 3a rule that a route which confers a grant or can lift a restriction is. The other ten writes keep the method default `write`: editing, publishing and retiring a definition are policy changes like the access policies of wave 3a, revoke and cancel are containment (owner decision of 2026-12-17), and an ordinary decision is the module's everyday work. The `sensitive_write` count goes from 21 to 24; `costly_write` stays 12.

Machine credentials. The ten factory writes behind a non-read guard declare `machineWrite: "refuse"`, which keeps the answers of the hand-rolled openings (they passed no client address, and the ADR-0092 ceiling refuses the actions other than `create` and `update`). `validate` is a read-only dry run on a `POST` behind a read guard and declares nothing, so a read-only credential still reaches it. The two helper routes keep their own guard call and are unchanged.

Differences from main, all the factory's. On the factory routes the body size answer, the unstorable text refusal, the `status`, `cursor` and `lifecycleStatus` query refusals now come after the permission answer (held by `prepare`): an unauthorized caller gets `403` and a decision-log row instead of a `400` or `413` that preceded the check, and the request clock is taken before the body is read.

Contract: the thirteen newly limited operations reference the shared `RateLimited` (additive 429 only), acknowledged in the frozen-contract test. Evidence: `tests/route-rate-limit-step4-wave6.test.ts` (source-level, DB-free) and `tests/integration/route-rate-limit-step4-wave6.integration.test.ts` (the real handlers).

### 2027-01-02: step 4 wave 7 moves the blog configuration and taxonomy routes onto the factories

Step 4, seventh wave, part of one module: the 13 route files under `src/pages/api/v1/blog` for ads, menus, widgets, templates, terms, theme, settings and internal tag link settings move onto `defineTenantRoute` with the same permission checks, audit rows, soft delete, cache purge enqueues, error codes and response shapes. The read handlers in those files move with them and are not charged. Sixteen write handlers become limited, all in the method default class `write`: they edit a site's presentation and taxonomy and none confers a grant or lifts a restriction. The retired `POST /blog/ads` and `PATCH /blog/ads/{id}` stubs (`410`, answered before any authentication) have no principal and stay as they are, although the hand-rolled count includes them. The ratchet goes from 106 to 93 files; 50 hand-rolled write handlers without a limiter remain (blog posts and pages 13, the two retired ad stubs, auth 12, sync 6, tenant 5, and 12 in 5 smaller modules), plus three helper-limited routes.

Machine credentials. The sixteen factory writes declare `machineWrite: "refuse"`, which keeps the answers of the hand-rolled openings (they passed no client address).

Differences from main, all the factory's. The body size answer, the unstorable text refusal and the body and query validation that preceded the permission check (`PATCH` on terms, templates, menus, widgets, settings and tag link settings; the `GET` query checks on terms and widgets) now come after the permission answer: an unauthorized caller gets `403` and a decision-log row.

Contract: the sixteen newly limited operations reference the shared `RateLimited` (additive 429 only), acknowledged in the frozen-contract test. Evidence: `tests/route-rate-limit-step4-wave7.test.ts` (source-level, DB-free) and `tests/integration/route-rate-limit-step4-wave7.integration.test.ts` (the real handlers).

### 2027-01-02: step 4 wave 8 covers tenant domains, media, form drafts, module sync and the domain event operator routes

Step 4, eighth wave: 10 route files move onto `defineTenantRoute` with the same permission checks, idempotency scopes, hashes and replay, audit rows, soft delete, error codes and response shapes: `tenant/domains` (collection, item, `set-primary`), `modules/sync`, `media/enforcement`, `media/news-images/upload-sessions` (create, cancel) and `form-drafts` (collection, item, `submit`). Their read handlers move with them and are not charged. The upload session keeps signing its URL after the commit: the factory handler returns a placeholder and a wrapper signs after `await route(context)`, the shape `media/objects/{id}/download-url` already uses.

Four writes cannot be expressed by the factory and call `checkRouteRateLimit` after the permission decision and before any idempotency lookup, in the helper ledger under #1993: `tenant/domains/{id}/verify` (a DNS lookup between two transactions; it keeps its own per-principal limit on lookups) and the `domain-events` consumer `pause` and `resume` and delivery `replay` (`authorizeOutboxReader`, ADR-0183).

All sixteen are in the method default class `write`: none confers a grant, lifts an access restriction or spends at a paid provider. The ratchet goes from 93 to 83 files; 34 hand-rolled write handlers without a limiter remain (blog posts and pages 13, the two retired ad stubs, auth 12, sync 6, and the data lifecycle legal hold create), plus seven helper-limited routes. `POST /api/v1/access/evaluate` stays as recorded for wave 3a.

Machine credentials. The factory writes declare `machineWrite: "refuse"`, which keeps the answers of the hand-rolled openings (they passed no client address).

Differences from main, all the factory's. On the moved routes the body size answer, the unstorable text refusal, the `cursor` query refusal on `GET /tenant/domains`, the `status` query refusal on `GET /form-drafts`, the `502`, `503` and `400` upload session refusals (already held) and the module registry failure on `modules/sync` (`500 MODULE_REGISTRY_INVALID`) now come after the permission answer.

Contract: the fifteen newly limited operations that lacked it reference the shared `RateLimited` (additive 429 only; `verify` already declared a 429), acknowledged in the frozen-contract test. Evidence: `tests/route-rate-limit-step4-wave8.test.ts` (source-level, DB-free) and `tests/integration/route-rate-limit-step4-wave8.integration.test.ts` (the real handlers).

## Appendix A — authenticated write and heavy routes with no limiter today

**How it was derived.** Reading code at `origin/main` `1a3b5e2df`, with a throwaway Bun script (not committed: the repo has inventory generators for counts, but none for per-route limiter coverage, and a list that is regenerated per classification PR is better produced by the reviewer running the same walker than by a committed generated file that rots) that:

1. calls `discoverRouteHandlers` from `scripts/lib/route-handler-graph.ts` (every exported `GET`/`POST`/`PUT`/`PATCH`/`DELETE` of a file under `src/pages/api/v1`, 783 handlers in all);
2. asks `reaches(RATED, file, method)` (the call graph of that handler through same-file symbols and relative imports, matching `checkRateLimit`, `checkSharedRateLimit` or `checkAuthRateLimit`), the same question the `429` contract test asks;
3. classifies the authentication shape by file text: `tenant` (the handler names `defineTenantRoute`), `self-service` (`defineSelfServiceTenantRoute`), `hand-rolled-auth` (the file calls `withTenant`, `resolveAuthInputs`, `authorizeInTransaction`, `resolveTenantContext` or `hashSessionToken` without a factory), and drops everything else (public and webhook handlers, which have their own protections and are out of scope here);
4. keeps non-GET handlers, and `GET` handlers whose work class is `reporting` or whose path contains `export` or `report` (the "heavy read" candidates: a heuristic, to be reviewed per module).

**Counts.** Of 467 non-GET handlers, 49 reach a limiter and 418 are not matched as limited. Of those, 417 are authenticated write handlers (below); the remaining one is a handler with no principal (public). 22 `GET` handlers are heavy-read candidates with no limiter. By tag: `tenant` 248 writes and 13 heavy reads; `self-service` 2 writes; `hand-rolled-auth` 167 writes and 9 heavy reads.

**Limits of the inventory.** Textual call-graph walk: a limiter applied through a path alias, a class method, an object-literal method or a re-export is missed (so a route may appear here that is in fact limited); a `hand-rolled-auth` tag is by file text and some of those handlers delegate to a module function that applies the check, so each module's list needs a human pass before it becomes an opt-out or a classification. The class column (`sensitive_write`, `costly_write`) is NOT assigned here: that is the per-module review of migration step 3. Method and path are written relative to `/api/v1`; `[tag]` is the authentication shape.

**`abac`**

```text
PATCH /policies/{id}  [hand-rolled-auth]
POST /policies  [hand-rolled-auth]
```

**`access`**

```text
DELETE /delegated-grants/{id}  [tenant]
POST /delegated-grants  [tenant]
POST /evaluate  [hand-rolled-auth]
POST /machine-credentials/{id}/revoke  [tenant]
POST /machine-credentials  [tenant]
POST /assignments  [hand-rolled-auth]
DELETE /assignments  [hand-rolled-auth]
PUT /policies/{id}  [hand-rolled-auth]
POST /policies/{id}/disable  [hand-rolled-auth]
POST /policies/{id}/enable  [hand-rolled-auth]
POST /policies/simulate  [hand-rolled-auth]
POST /policies  [hand-rolled-auth]
DELETE /partner-engagements/{id}  [tenant]
POST /partner-engagements  [tenant]
```

**`analytics`**

```text
PATCH /settings  [hand-rolled-auth]
POST /retention/purge  [hand-rolled-auth]
```

**`auth`**

```text
PATCH /sso-providers/{id}  [hand-rolled-auth]
DELETE /sso-providers/{id}  [hand-rolled-auth]
POST /sso-providers  [hand-rolled-auth]
POST /sso/{providerKey}/link  [hand-rolled-auth]
POST /sso/{providerKey}/unlink  [hand-rolled-auth]
PATCH /sso-policy  [hand-rolled-auth]
POST /mfa/recovery-codes/regenerate  [hand-rolled-auth]
POST /mfa/admin/reset  [hand-rolled-auth]
PUT /mfa/policy  [hand-rolled-auth]
POST /mfa/totp/disable  [hand-rolled-auth]
POST /logout  [hand-rolled-auth]
```

**`blog`**

```text
PATCH /templates/{id}  [hand-rolled-auth]
DELETE /templates/{id}  [hand-rolled-auth]
POST /templates  [hand-rolled-auth]
PATCH /internal-tag-links/settings  [hand-rolled-auth]
PATCH /ads/{id}  [hand-rolled-auth]
DELETE /ads/{id}  [hand-rolled-auth]
POST /ads  [hand-rolled-auth]
GET /search  [hand-rolled-auth, heavy read]
PATCH /posts/{id}  [hand-rolled-auth]
DELETE /posts/{id}  [hand-rolled-auth]
POST /posts/{id}/publish  [hand-rolled-auth]
POST /posts/{id}/archive  [hand-rolled-auth]
POST /posts/{id}/revisions/{revisionId}/restore  [hand-rolled-auth]
POST /posts/{id}/restore  [hand-rolled-auth]
POST /posts/{id}/submit-review  [hand-rolled-auth]
POST /posts/{id}/schedule  [hand-rolled-auth]
POST /posts/{id}/purge  [hand-rolled-auth]
POST /posts  [hand-rolled-auth]
PATCH /widgets/{id}  [hand-rolled-auth]
DELETE /widgets/{id}  [hand-rolled-auth]
POST /widgets  [hand-rolled-auth]
PATCH /menus/{id}  [hand-rolled-auth]
DELETE /menus/{id}  [hand-rolled-auth]
POST /menus  [hand-rolled-auth]
PATCH /settings  [hand-rolled-auth]
PATCH /institutions/{id}  [tenant]
DELETE /institutions/{id}  [tenant]
POST /institutions/{id}/restore  [tenant]
POST /institutions/{id}/purge  [tenant]
POST /institutions  [tenant]
PATCH /theme  [hand-rolled-auth]
PATCH /terms/{id}  [hand-rolled-auth]
DELETE /terms/{id}  [hand-rolled-auth]
POST /terms  [hand-rolled-auth]
PATCH /pages/{id}  [hand-rolled-auth]
DELETE /pages/{id}  [hand-rolled-auth]
POST /pages/{id}/publish  [tenant]
POST /pages/{id}/archive  [tenant]
POST /pages/{id}/restore  [tenant]
POST /pages/{id}/purge  [tenant]
POST /pages  [hand-rolled-auth]
```

**`booking`**

```text
PATCH /schedules/{id}  [tenant]
DELETE /schedules/{id}  [tenant]
POST /schedules  [tenant]
PATCH /resources/{id}  [tenant]
DELETE /resources/{id}  [tenant]
POST /resources/{id}/restore  [tenant]
POST /resources  [tenant]
PATCH /offerings/{id}  [tenant]
DELETE /offerings/{id}  [tenant]
POST /offerings/{id}/restore  [tenant]
POST /offerings  [tenant]
GET /reports/occupancy  [tenant, heavy read]
GET /reports/utilization  [tenant, heavy read]
GET /reports/reservations  [tenant, heavy read]
DELETE /schedule-exceptions/{id}  [tenant]
POST /schedule-exceptions  [tenant]
POST /reservations/{id}/cancel  [tenant]
POST /reservations/{id}/no-show  [tenant]
POST /reservations/{id}/confirm  [tenant]
POST /reservations/{id}/reschedule  [tenant]
POST /reservations/{id}/check-out  [tenant]
POST /reservations/{id}/check-in  [tenant]
POST /reservations  [tenant]
PUT /policy  [tenant]
PATCH /resource-pools/{id}  [tenant]
DELETE /resource-pools/{id}  [tenant]
POST /resource-pools/{id}/restore  [tenant]
POST /resource-pools  [tenant]
POST /blocks/{id}/release  [tenant]
POST /blocks  [tenant]
```

**`channel-accounts`**

```text
POST /connections/{id}/revoke  [tenant]
POST /connections/oauth/start  [tenant]
PUT /accounts/{id}/capabilities/{capability}  [tenant]
PUT /accounts/{id}/credential  [tenant]
POST /accounts/{id}/disconnect  [tenant]
DELETE /accounts/{id}/assignments/{assignmentId}  [tenant]
POST /accounts/{id}/assignments  [tenant]
POST /accounts/{id}/webhook-subscription  [tenant]
PUT /accounts/{id}/access-mode  [tenant]
POST /accounts/{id}/attest-device  [tenant]
PUT /accounts/{id}/publish-authorization  [tenant]
PATCH /accounts/{id}  [tenant]
DELETE /accounts/{id}  [tenant]
POST /accounts  [tenant]
POST /claims/release  [tenant]
POST /risk-acknowledgements/{id}/revoke  [tenant]
POST /risk-acknowledgements  [tenant]
```

**`comments`**

```text
POST /admin/bulk-moderate  [hand-rolled-auth]
POST /admin/{id}/archive  [hand-rolled-auth]
POST /admin/{id}/restore  [hand-rolled-auth]
POST /admin/{id}/moderate  [hand-rolled-auth]
POST /admin/{id}/delete  [tenant]
PUT /admin/settings  [hand-rolled-auth]
POST /{id}/delete-request  [hand-rolled-auth]
PATCH /{id}  [hand-rolled-auth]
```

**`crm-follow-up`**

```text
POST /leads/{leadId}/stop-signals  [tenant]
POST /tasks/{id}/complete  [tenant]
POST /tasks/{id}/cancel  [tenant]
POST /rules/{id}/archive  [tenant]
POST /rules/{id}/revisions  [tenant]
POST /rules/simulate  [tenant]
POST /rules  [tenant]
PATCH /settings  [tenant]
```

**`crm-leads`**

```text
PATCH /extension-fields/{id}  [tenant]
POST /extension-fields  [tenant]
POST /conversions/{id}/reverse  [tenant]
POST /merges/{id}/revert  [tenant]
PUT /leads/{id}/extensions  [tenant]
POST /leads/{id}/restore  [tenant]
POST /leads/{id}/assign  [tenant]
POST /leads/{id}/move  [tenant]
DELETE /leads/{id}/notes/{noteId}  [tenant]
POST /leads/{id}/notes  [tenant]
POST /leads/{id}/manual-conversions  [tenant]
POST /leads/{id}/touches  [tenant]
POST /leads/{id}/anonymize  [tenant]
POST /leads/{id}/conversions  [tenant]
PATCH /leads/{id}  [tenant]
DELETE /leads/{id}  [tenant]
POST /leads/{id}/milestones  [tenant]
POST /leads  [tenant]
POST /leads/merge  [tenant]
PUT /intake-rules  [tenant]
POST /pipelines/{id}/revisions  [tenant]
POST /pipelines  [tenant]
PATCH /settings  [tenant]
POST /contact-link-evidence/{id}/revoke  [tenant]
POST /contact-link-evidence  [tenant]
PATCH /milestone-types/{id}  [tenant]
POST /milestone-types  [tenant]
```

**`data-lifecycle`**

```text
POST /subject-requests/export  [tenant]
POST /subject-requests/{id}/decide  [tenant]
POST /subject-requests/erase  [tenant]
POST /legal-holds  [hand-rolled-auth]
POST /dry-run  [hand-rolled-auth]
POST /legal-holds/{id}/release  [hand-rolled-auth]
```

**`domain-events`**

```text
POST /consumers/{name}/resume  [hand-rolled-auth]
POST /consumers/{name}/pause  [hand-rolled-auth]
POST /deliveries/{id}/replay  [hand-rolled-auth]
```

**`email`**

```text
PATCH /templates/{id}  [hand-rolled-auth]
DELETE /templates/{id}  [hand-rolled-auth]
POST /templates/{id}/restore  [hand-rolled-auth]
POST /templates/{id}/preview  [hand-rolled-auth]
POST /templates  [hand-rolled-auth]
PUT /sender-policy  [tenant]
POST /announcements/preview  [hand-rolled-auth]
POST /announcements  [hand-rolled-auth]
POST /provider-events/{id}/review  [tenant]
POST /webhook-callbacks/{id}/revoke  [tenant]
POST /webhook-callbacks  [tenant]
DELETE /suppressions/{id}  [hand-rolled-auth]
POST /suppressions  [hand-rolled-auth]
POST /senders/{accountId}/test-send  [tenant]
POST /messages/{id}/cancel  [hand-rolled-auth]
DELETE /test-recipients/{id}  [tenant]
POST /test-recipients  [tenant]
```

**`form-drafts`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/submit  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`hr-commission`**

```text
POST /accruals/{id}/approve  [tenant]
POST /accruals/{id}/pay  [tenant]
POST /accruals/{id}/release  [tenant]
POST /accruals/{id}/void  [tenant]
POST /accruals  [tenant]
PUT /intake/settings  [tenant]
PUT /rules/{id}  [tenant]
POST /rules/{id}/publish  [tenant]
POST /rules/{id}/retire  [tenant]
POST /rules  [tenant]
```

**`hr-workforce`**

```text
POST /attendance-events  [tenant]
DELETE /employments/{id}  [tenant]
POST /employments/{id}/restore  [tenant]
PUT /employments/{id}/account  [tenant]
POST /employments/{id}/terms  [tenant]
POST /employments  [tenant]
POST /geolocation/notices  [tenant]
POST /geolocation/notice-acknowledgements  [tenant]
PUT /geolocation/geofences/{id}  [tenant]
DELETE /geolocation/geofences/{id}  [tenant]
POST /geolocation/geofences/{id}/restore  [tenant]
POST /geolocation/geofences  [tenant]
PUT /geolocation/settings  [tenant]
POST /attendance-corrections/{id}/settle  [tenant]
POST /attendance-corrections/{id}/withdraw  [tenant]
POST /attendance-corrections  [tenant]
PATCH /shift-templates/{id}  [tenant]
DELETE /shift-templates/{id}  [tenant]
POST /shift-templates  [tenant]
POST /shift-assignments/{id}/publish  [tenant]
POST /shift-assignments/{id}/cancel  [tenant]
POST /shift-assignments  [tenant]
PUT /settings  [tenant]
```

**`identity`**

```text
POST /business-scope/exceptions/{id}/approve  [hand-rolled-auth]
POST /business-scope/exceptions/{id}/revoke  [hand-rolled-auth]
POST /business-scope/exceptions/{id}/reject  [hand-rolled-auth]
POST /business-scope/exceptions  [hand-rolled-auth]
POST /business-scope/assignments/{id}/revoke  [hand-rolled-auth]
POST /business-scope/assignments  [hand-rolled-auth]
```

**`idn-regions`**

```text
POST /datasets/{id}/activate  [tenant]
POST /datasets/rollback  [tenant]
```

**`inventory`**

```text
POST /adjustments/{id}/reversal  [tenant]
POST /adjustments  [tenant]
POST /openings  [tenant]
POST /movements  [tenant]
PATCH /locations/{id}  [tenant]
PUT /locations/{id}/negative-stock-policy  [tenant]
POST /locations  [tenant]
PUT /policy  [tenant]
GET /balances/reconciliation  [tenant, heavy read]
PUT /balances/threshold  [tenant]
POST /balances/rebuild  [tenant]
POST /transfers  [tenant]
```

**`invitations`**

```text
POST /{id}/resend  [tenant]
POST /{id}/revoke  [tenant]
POST /  [tenant]
```

**`media`**

```text
POST /news-images/upload-sessions/{id}/cancel  [hand-rolled-auth]
POST /news-images/upload-sessions/{id}/finalize  [hand-rolled-auth]
POST /news-images/upload-sessions  [hand-rolled-auth]
POST /enforcement  [hand-rolled-auth]
PATCH /objects/{id}  [tenant]
DELETE /objects/{id}  [tenant]
POST /objects/{id}/restore  [tenant]
POST /objects/{id}/purge  [tenant]
```

**`modules`**

```text
GET /{moduleKey}/audit  [tenant, heavy read]
POST /{moduleKey}/health/check  [hand-rolled-auth]
POST /sync  [hand-rolled-auth]
```

**`newsletter`**

```text
POST /subscribers/{id}/suppress  [tenant]
```

**`news-portal`**

```text
PATCH /homepage-sections/{id}  [hand-rolled-auth]
DELETE /homepage-sections/{id}  [hand-rolled-auth]
POST /homepage-sections  [hand-rolled-auth]
PATCH /ad-placements/{id}  [hand-rolled-auth]
DELETE /ad-placements/{id}  [hand-rolled-auth]
POST /ad-placements  [hand-rolled-auth]
```

**`offices`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`omes`**

```text
POST /jobs/{id}/cancel  [tenant]
POST /jobs/{id}/approve  [tenant]
PUT /repository-progress/config  [tenant]
DELETE /repository-progress/config  [tenant]
DELETE /servers/{id}  [tenant]
POST /servers/{id}/enrollment-challenges/{workerId}/revoke  [tenant]
```

**`omnichannel-inbox`**

```text
POST /conversations/{id}/status  [tenant]
POST /conversations/{id}/responses  [tenant]
POST /conversations/{id}/notes  [tenant]
POST /conversations/{id}/assignment  [tenant]
PUT /conversations/{id}/tags  [tenant]
POST /projection/rebuild  [tenant]
DELETE /tags/{id}  [tenant]
POST /tags  [tenant]
POST /sla-policies/{id}/retire  [tenant]
POST /sla-policies  [tenant]
```

**`partners`**

```text
PATCH /{partnerTenantId}/status  [tenant]
POST /  [tenant]
```

**`procurement`**

```text
PATCH /suppliers/{id}  [tenant]
DELETE /suppliers/{id}  [tenant]
POST /suppliers/{id}/restore  [tenant]
POST /suppliers/{id}/identifiers/{identifierId}/reveal  [tenant]
DELETE /suppliers/{id}/identifiers/{identifierId}  [tenant]
POST /suppliers/{id}/identifiers  [tenant]
POST /suppliers  [tenant]
GET /reports/suppliers  [tenant, heavy read]
GET /reports/receiving  [tenant, heavy read]
PUT /documents/{id}  [tenant]
GET /documents/reconciliation  [tenant, heavy read]
POST /documents/{id}/reversal  [tenant]
POST /documents/{id}/cancel  [tenant]
POST /documents/{id}/submit  [tenant]
POST /documents/{id}/finalise  [tenant]
POST /documents  [tenant]
PUT /policy  [tenant]
```

**`profiles`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [tenant]
POST /{id}/identifiers  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`push`**

```text
DELETE /subscriptions/{id}  [self-service]
POST /subscriptions  [self-service]
POST /messages/{id}/cancel  [tenant]
POST /test  [tenant]
```

**`registration-requests`**

```text
POST /{id}/approve  [tenant]
POST /{id}/reject  [tenant]
```

**`reports`**

```text
GET /module-usage  [tenant, heavy read]
GET /exports/runs/{id}/download  [hand-rolled-auth, heavy read]
POST /exports/{id}/disable  [hand-rolled-auth]
POST /exports/trigger  [hand-rolled-auth]
GET /exports/runs  [hand-rolled-auth, heavy read]
GET /exports  [hand-rolled-auth, heavy read]
POST /exports  [hand-rolled-auth]
GET /access-audit  [tenant, heavy read]
GET /sync-health  [tenant, heavy read]
GET /email-health  [hand-rolled-auth, heavy read]
GET /tenant-activity  [tenant, heavy read]
POST /projections/{key}/rebuild/cancel  [hand-rolled-auth]
POST /projections/{key}/rebuild  [hand-rolled-auth]
POST /projections/{key}/reconcile  [hand-rolled-auth]
GET /projections/{key}  [hand-rolled-auth, heavy read]
GET /projections  [hand-rolled-auth, heavy read]
```

**`roles`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [hand-rolled-auth]
POST /{id}/permissions  [hand-rolled-auth]
DELETE /{id}/permissions  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`seo`**

```text
POST /redirects/import  [hand-rolled-auth]
PUT /redirects/{id}  [hand-rolled-auth]
DELETE /redirects/{id}  [hand-rolled-auth]
POST /redirects/{id}/lifecycle  [hand-rolled-auth]
POST /redirects/capture-url-change  [hand-rolled-auth]
POST /redirects/validate  [hand-rolled-auth]
PUT /redirects/settings  [hand-rolled-auth]
POST /redirects  [hand-rolled-auth]
POST /not-found/{id}  [hand-rolled-auth]
DELETE /not-found/{id}  [hand-rolled-auth]
PUT /config  [hand-rolled-auth]
```

**`settings`**

```text
PATCH /  [hand-rolled-auth]
```

**`site-profile`**

```text
PUT /  [tenant]
```

**`site-search`**

```text
GET /index/status  [hand-rolled-auth, heavy read]
POST /index/reconcile  [hand-rolled-auth]
GET /index/failures  [hand-rolled-auth, heavy read]
POST /index/rebuild  [hand-rolled-auth]
PUT /settings  [hand-rolled-auth]
```

**`social-publishing`**

```text
POST /jobs/{id}/retry  [tenant]
POST /publications/{id}/cancel  [tenant]
POST /publications/{id}/approve  [tenant]
POST /publications/{id}/schedule  [tenant]
POST /publications  [tenant]
PATCH /rules/{id}  [tenant]
POST /rules  [tenant]
PATCH /settings  [tenant]
```

**`sync`**

```text
PATCH /nodes/{id}  [hand-rolled-auth]
POST /pull  [hand-rolled-auth]
POST /push  [hand-rolled-auth]
POST /object-queue/{id}/retry  [hand-rolled-auth]
POST /conflicts/{id}/resolve  [hand-rolled-auth]
POST /objects  [hand-rolled-auth]
```

**`tax`**

```text
POST /quote  [tenant]
GET /reports/reconciliation  [tenant, heavy read]
POST /snapshots/{id}/reverse  [tenant]
POST /snapshots  [tenant]
POST /rule-versions/{id}/publish  [tenant]
POST /rule-versions  [tenant]
```

**`telegram`**

```text
POST /bindings/me/confirm  [tenant]
POST /bindings/me/revoke  [tenant]
POST /bindings/me/reject  [tenant]
POST /bindings/{id}/revoke  [tenant]
POST /links  [tenant]
PUT /settings  [tenant]
```

**`telegram-engagement`**

```text
POST /contacts/{id}/messages  [tenant]
POST /contacts/{id}/consent-prompts  [tenant]
POST /contacts/{id}/erase  [tenant]
POST /bots/{id}/rotate  [tenant]
POST /bots/{id}/revoke  [tenant]
POST /bots  [tenant]
```

**`tenant`**

```text
PATCH /domains/{id}  [hand-rolled-auth]
DELETE /domains/{id}  [hand-rolled-auth]
POST /domains/{id}/set-primary  [hand-rolled-auth]
POST /domains  [hand-rolled-auth]
POST /modules/presets/{presetName}/apply  [tenant]
POST /modules/{moduleKey}/disable  [hand-rolled-auth]
POST /modules/{moduleKey}/enable  [hand-rolled-auth]
PATCH /modules/{moduleKey}/settings  [hand-rolled-auth]
PUT /navigation/sidebar  [tenant]
DELETE /navigation/sidebar  [tenant]
```

**`tenants`**

```text
POST /{id}/restore  [tenant]
POST /{id}/suspend  [tenant]
POST /  [tenant]
```

**`theming`**

```text
POST /publish  [hand-rolled-auth]
POST /retire  [hand-rolled-auth]
POST /preview  [hand-rolled-auth]
POST /rollback  [hand-rolled-auth]
POST /validate  [hand-rolled-auth]
PUT /draft  [hand-rolled-auth]
```

**`user-groups`**

```text
PATCH /{id}  [tenant]
POST /members  [tenant]
DELETE /members  [tenant]
POST /  [tenant]
```

**`users`**

```text
PATCH /{id}  [hand-rolled-auth]
POST /{id}/sessions/revoke-all  [tenant]
```

**`website-engagement`**

```text
POST /sources/{id}/rotate  [tenant]
POST /sources/{id}/revoke  [tenant]
PATCH /sources/{id}  [tenant]
DELETE /sources/{id}  [tenant]
POST /sources  [tenant]
POST /submissions/{id}/withdraw  [tenant]
POST /submissions/{id}/reveal  [tenant]
```

**`whatsapp`**

```text
PUT /sender-policy  [tenant]
DELETE /suppressions/{id}  [tenant]
POST /suppressions  [tenant]
POST /meta-signals/{id}/clear-restriction  [tenant]
POST /messages/{id}/cancel  [tenant]
PUT /meta-templates  [tenant]
POST /consents/{id}/withdraw  [tenant]
POST /consents  [tenant]
```

**`workflows`**

```text
POST /instances/{id}/cancel  [hand-rolled-auth]
POST /tasks/{id}/reassign  [hand-rolled-auth]
POST /tasks/{id}/decisions  [hand-rolled-auth]
POST /tasks/{id}/force-decision  [hand-rolled-auth]
PUT /definitions/{id}  [hand-rolled-auth]
DELETE /definitions/{id}  [hand-rolled-auth]
POST /definitions/{id}/publish  [hand-rolled-auth]
POST /definitions/{id}/retire  [hand-rolled-auth]
POST /definitions/{id}/new-version  [hand-rolled-auth]
POST /definitions/{id}/validate  [hand-rolled-auth]
POST /definitions  [hand-rolled-auth]
POST /delegations/{id}/revoke  [hand-rolled-auth]
POST /delegations  [hand-rolled-auth]
```
