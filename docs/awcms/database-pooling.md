🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](database-pooling.id.md)

# Database Connection Pooling and Backpressure

> **Document status (AWCMS).** The three pooling/backpressure layers below
> (`Bun.SQL` pool, work-class concurrency gate, circuit breaker) are inherited
> from the `awcms-mini` technical base (Issue 10.2 in the origin repo) as
> generic mechanisms already verified there. In AWCMS the mechanisms apply
> from the foundation onwards, but the **ERP endpoint/work-class
> classification examples below (journal posting, payroll run, etc.) are
> planned targets** — no ERP domain endpoint actually calls `withTenant` with
> those classifications yet, because the modules are not implemented.

This document records the pooling/backpressure implementation standard for
AWCMS (inherited from the `awcms-mini` base, with the related governance/ADR
docs for RLS/RBAC-ABAC and the threat model).

## Summary

```mermaid
flowchart LR
  Req[Request] --> Gate{Pool gate per work class}
  Gate -->|slot available| Conn[(Connection)]
  Gate -->|full| Queue[Queue + timeout]
  Queue -->|timeout| Busy[503 DATABASE_BUSY]
  Conn --> CB{Circuit breaker}
  CB -->|open| Busy
```

Three independent layers work together:

1. **`Bun.SQL` pool config** (`src/lib/database/client.ts`) — the physical
   connection pool to PostgreSQL.
2. **Work-class concurrency gate** (`src/lib/database/work-class.ts`) — a
   pure application semaphore in front of the pool, limiting concurrency per
   kind of load.
3. **Circuit breaker** (`src/lib/database/circuit-breaker.ts`) — fail-fast
   when database transactions fail consecutively.

Both of them (gate + breaker) are integrated through a single point:
`withTenant` (`src/lib/database/tenant-context.ts`) — every existing endpoint
calls `withTenant`, so this protection applies automatically without changing
every route.

## 1. Bun.SQL pool config

`getDatabaseClient()` configures `Bun.SQL` with:

| Option                         | Source                          | Default |
| ------------------------------ | ------------------------------- | ------- |
| `max`                          | `DATABASE_POOL_MAX`             | `20`    |
| `prepare`                      | `DATABASE_PGBOUNCER !== "true"` | `true`  |
| `connection.statement_timeout` | `DATABASE_STATEMENT_TIMEOUT_MS` | `15000` |

Implementation note: `onconnect` on `Bun.SQL.Options` (see
`node_modules/bun-types/sql.d.ts`) is typed `(err: Error | null) => void` — it
only reports whether a connection attempt succeeded or failed, it does **not**
give access to a client for running SQL (the JSDoc example
`onconnect: (client) => ...` in that same type file is inconsistent with its
actual signature). The type-correct and documented way to apply session GUCs
such as `statement_timeout` on every pooled connection is the `connection`
option ("Postgres client runtime configuration options", see
postgresql.org/docs/current/runtime-config-client.html). `onconnect` is still
used, only to record connection failures to the structured logger.

## 2. Work-class concurrency gate

`src/lib/database/work-class.ts` is an in-memory per-process semaphore (not
cross-instance). Five work classes and their concurrency limits:

| Work class             | Example (ERP target)                                 | Priority  | Max |
| ---------------------- | ---------------------------------------------------- | --------- | --: |
| `critical_transaction` | Journal/ledger posting, payroll run, stock movement  | Highest   |  10 |
| `interactive`          | Admin CRUD, master data search                       | High      |   8 |
| `reporting`            | Financial/inventory reports, dashboard               | Medium    |   4 |
| `background_sync`      | Sync push/pull, outbox, external integration         | Low       |   4 |
| `maintenance`          | Migration, backup                                    | Scheduled |   1 |
| `realtime_stream`      | Per-tick read of an open SSE progress stream (#1171) | Low       |   3 |

These numbers are small and fixed (not env-tunable) on purpose — they are far
below `DATABASE_POOL_MAX` (default 20) so there is still headroom in the
`Bun.SQL` pool itself, and their ordering follows priority:
`critical_transaction` gets the largest allocation because it has the highest
priority; `maintenance` is serialised (`max: 1`) because it is not an
interactive HTTP concern.

When a class is full, the next caller enters a FIFO queue until a slot frees
up or `timeoutMs` runs out. The timeout rejects with `WorkClassTimeoutError`
(not string-matching an error message), so callers can map it to
`503 DATABASE_BUSY` type-safely.

**The queue is bounded** (inherited from the base, `awcms-mini` Issue #743):
the per-work-class queue is NOT unbounded — as soon as the queue reaches
`max concurrency x DATABASE_WORK_CLASS_QUEUE_MULTIPLIER` (default `4`, clamped
to `[1, 20]`), the next caller is rejected IMMEDIATELY with
`WorkClassQueueFullError` (different from `WorkClassTimeoutError` — it never
waits at all), mapped to `503 DATABASE_BUSY` + a `Retry-After` header. This
closes the "cascading timeout chain" risk (the queue grows without bound and
every caller waits the full `timeoutMs` before finally failing) — see
[`database-capacity-runbook.md`](database-capacity-runbook.md) §Graceful
saturation behavior.

`critical_transaction` and `maintenance` already exist in the
types/configuration for the needs of ERP modules (e.g. journal/payroll posting
endpoints) but are **not used by any endpoint yet** because no ERP module is
implemented — once the first finance/HR-payroll module exists, its posting
endpoint is expected to classify itself as `critical_transaction`.

### CPU-bound work does not belong inside a slot (Issue #1962)

A work-class slot is held from `BEGIN` to `COMMIT`, so anything slow that runs
inside the transaction holds a pool connection and a slot with it. argon2id
(64 MiB, tens to hundreds of milliseconds per operation) used to run inside the
login transaction, which capped a process at about eight logins in flight and
let a login burst push other `interactive` requests into `503 DATABASE_BUSY`.
Login and password reset now verify and hash **between** two short
transactions, and argon2id has its own gate, `auth_hash`
(`src/lib/auth/password-hash-gate.ts`), sized by CPU rather than by the pool:
vCPUs / `APP_PROCESS_COUNT` concurrent operations, a bounded queue of 4× that,
2 s queue timeout, and `503 AUTH_BUSY` + `Retry-After: 2` + `Cache-Control: no-store` when it is full. The gate is process-wide, not per tenant or per source, so it relies on the per-IP and per-tenant login rate limits in front of it for fairness. No argon2id operation runs inside a transaction anywhere in `src` any more. The second slice of #1962 moved the rest out too: own-password change (verify of the current password and hash of the new one), the current-password re-authentication (MFA enrolment, end-everywhere), invitation acceptance, tenant provisioning and the setup wizard. A handler that holds `tx` asks for the work by **returning** an `OutsideTransactionWork` (`src/lib/auth/outside-transaction-work.ts`); the route factories and the few hand-written routes run it between two transactions (`runWithOutsideWork`) and call the handler again with the result as `proof`, so a handler runs up to twice per request and its first pass writes nothing. The second pass takes the principal row lock first (the lock order of login and reset), re-reads what it decides on, and writes only if the credential is still the hash that was verified. A credential nobody will ever know (registration approval, SSO provisioning, a second tenant of a person who already has a global credential) is made by `generateUnusablePasswordHash`, which needs no argon2id run. `tests/password-hash-outside-transaction.test.ts` fails on any hash or verify call inside a transaction.

## 3. Circuit breaker

`src/lib/database/circuit-breaker.ts` is a standard 3-state breaker
(`closed → open → half_open → closed`), a pure function of the `now: Date`
injected by the caller (there is no hidden `Date.now()`), so it is fully
unit-testable without waiting on real time.

- **Closed → Open**: after `failureThreshold` (5) consecutive failures.
- **Open → Half-open**: after `openDurationMs` (30 seconds) has elapsed since
  the breaker opened, exactly one attempt is allowed through. The attempt is
  **reserved**: `tryAcquire(now)` returns a permit to the first caller and
  `null` to every other caller until that probe reports back. (Issue #1409:
  the old `canAttempt` only read the state, so every caller that asked before
  the probe finished got through.)
- **Half-open → Closed**: the attempt succeeds.
- **Half-open → Open**: the attempt fails; the `openDurationMs` window
  restarts from the time of that failure.

- **Probe lifecycle**: `recordSuccess`/`recordFailure` resolve the probe. A
  call that ends with no verdict for the breaker (e.g. a per-message
  rejection, a client-input error) calls `permit.release()` so the next
  caller takes the probe. A probe that is never resolved at all expires after
  `probeTimeoutMs` (default `openDurationMs`), so the breaker cannot stay
  `half_open` forever.
- **Reserve vs peek**: `tryAcquire` is for a caller that is about to make the
  call. `wouldAllowAttempt(now)` is read-only (dispatcher gates, health
  checks): it reserves nothing and guarantees nothing. The batch dispatchers
  for WhatsApp, Telegram and push still only peek once per pass; the single
  probe is held by their ADAPTERS instead (Fonnte, Meta Cloud, StarSender,
  Telegram, Web Push, FCM): each `send` calls `tryAcquire` first and hands the
  probe back in a `finally` when the call gave the breaker no verdict (a
  credential problem, a dead subscription, a bad message, a throw). A refused
  send returns `skipped: true` and nothing reaches the provider; the dispatcher
  holds the row (WhatsApp: `retry_wait` for the sender-hold window; Telegram:
  the row and the rest of the batch are released for 30 s; push: deferred for
  30 s) with `retry_count` unchanged and no delivery attempt recorded. The key
  is the adapter's own breaker key, so one WhatsApp sender's held probe never
  skips another sender.
- **Per process only**: the reservation lives in this process's memory (it is
  atomic because the synchronous `tryAcquire` runs to completion on a single
  JS thread). With several replicas each one admits its own probe;
  single-flight across replicas is **not** claimed.
- **Metrics**: unchanged and bounded. `provider_call_total`/
  `provider_circuit_state` are emitted on recorded outcomes only, labelled by
  provider family; a refused `tryAcquire` adds no series.

One breaker instance is shared across the whole application (module-level
singleton `getDatabaseCircuitBreaker()`), not per-request — so failures
accumulated across requests/tenants trigger a single fail-fast decision for
all traffic.

## 4. Integration into `withTenant`

```ts
withTenant(sql, tenantId, fn, {
  workClass: "background_sync", // default: "interactive"
  queueTimeoutMs: 2000 // default: 2000
});
```

The flow:

1. Check `circuitBreaker.tryAcquire(now)` — if `false`, go straight to
   `503 DATABASE_BUSY` + `Retry-After: 30` + `Cache-Control: no-store`
   (skipping the queue entirely, fail-fast). Every `DATABASE_BUSY` answer
   carries `Cache-Control: no-store`, so a CDN or shared cache never stores it.
2. `acquireWorkClassSlot(workClass, queueTimeoutMs)`:
   - The queue is already full (see §2 above) → reject immediately
     with `WorkClassQueueFullError`; record `database.pool.rejected`
     through the structured logger (`src/lib/logging/logger.ts`),
     then `503 DATABASE_BUSY` + `Retry-After: 2`.
   - Waited and then timed out → `WorkClassTimeoutError`; record
     `database.pool.saturated`, then `503 DATABASE_BUSY` +
     `Retry-After: 2`.
3. Run the transaction as usual (`SET LOCAL app.current_tenant_id`, then
   `fn(tx)`).
4. `finally`: release the work-class slot.
5. Success → `circuitBreaker.recordSuccess()`; the transaction/`fn` throwing
   an **infrastructure** exception → `circuitBreaker.recordFailure()` and then
   the exception is rethrown (Issue #1967: only a `Bun.SQL.PostgresError` with
   SQLSTATE class `08`, `53`, `57P01`-`57P03` or `58`, or a Bun-raised
   connection error such as `ERR_POSTGRES_CONNECTION_CLOSED`, counts; query
   timeout `57014`, `40*` deadlock/serialization, `55P03` lock timeout and any
   non-Postgres exception thrown by the handler are rethrown without a verdict
   and logged as `database.non_infrastructure_error_excluded`) (not `fail()` which returns a Response — an ABAC/validation error
   response from an `fn` that does not throw still counts as a "success" at
   the breaker level, because the breaker measures database
   transaction/connection failures, not business logic).

   Two exceptions in the catch block that do **not** call
   `recordFailure()` even though they throw an exception, because both are
   reasonable business-logic/concurrency outcomes, not database infra
   failures (inherited from the base):
   - `IdempotencyRaceLostError` — a benign race in
     `saveIdempotencyRecord`.
   - `Bun.SQL.PostgresError` with a SQLSTATE of class `23` (integrity
     constraint violation — `23503` foreign_key_violation, `23505`
     unique_violation, `23514` check_violation, etc.). An
     `INSERT`/`UPDATE` that fails because of an FK/unique constraint (e.g.
     the caller sent a `tenantId` that does not exist) does not count as an
     infra failure — preventing a handful of requests with invalid input
     from opening an application-wide breaker.
   - `Bun.SQL.PostgresError` with a SQLSTATE of class `54` (program limit
     exceeded — `54000`, e.g. an index row size over the btree maximum caused by
     an oversized caller-supplied value) — a property of the input, not of
     database health. `Idempotency-Key` is bounded at the middleware
     (1 to 255 visible ASCII characters, documented in the contract as the shared
     `components.parameters.IdempotencyKey`, ADR-0129); this exclusion is the defence in
     depth for any other unbounded value.
   - `Bun.SQL.PostgresError` with a SQLSTATE of class `22` (data exception —
     `22P02` invalid_text_representation, `22003` numeric_value_out_of_range,
     etc.) — a generalisation of class `23` above, equally "caller input of
     the wrong shape", not an infra failure (e.g. a non-UUID string compared
     against a `uuid` column). Every caller-supplied identifier must be
     validated with `assertUuid()` before touching SQL; this exception closes
     the structural hole rather than waiting for a particular endpoint to
     reproduce it.

     Other error classes (dropped connection, timeout, syntax error,
     permission denied, etc.) still count as failures as usual.

Endpoints reclassified away from the default `"interactive"` (a planned
target, not implemented in AWCMS yet):

- `background_sync`: sync push/pull/status endpoints, object dispatch,
  conflict resolution (the same pattern as the `awcms-mini` base).
- `reporting`: financial/inventory report and audit log endpoints.

Built since Issue #2323: the Meta webhook
(`POST /api/v1/whatsapp/webhooks/meta/{token}`) runs in `background_sync`. One
full webhook takes seconds, and Meta repeats a refused one, whereas a person
waits for a screen.

All other endpoints are expected to stay on the default `"interactive"`.

Type note: the `withTenant<T>` signature is generic, but in practice every
real call site uses `T = Response` (every existing endpoint returns the
`withTenant` result straight from its handler). That is why `fail(...)` inside
`withTenant` is cast to `T` — safe in practice even though the generic
signature does not enforce it statically.

## 5. Health endpoint

`GET /api/v1/database/pool/health` (no auth, following the precedent of
`/api/v1/health` which is also public) reports:

```json
{
  "success": true,
  "data": {
    "status": "healthy",
    "databaseReachable": true,
    "circuitBreakerState": "closed",
    "workClasses": [
      {
        "workClass": "critical_transaction",
        "active": 0,
        "max": 10,
        "queued": 0,
        "maxQueueDepth": 40
      },
      {
        "workClass": "interactive",
        "active": 0,
        "max": 8,
        "queued": 0,
        "maxQueueDepth": 32
      },
      {
        "workClass": "reporting",
        "active": 0,
        "max": 4,
        "queued": 0,
        "maxQueueDepth": 16
      },
      {
        "workClass": "background_sync",
        "active": 0,
        "max": 4,
        "queued": 0,
        "maxQueueDepth": 16
      },
      {
        "workClass": "maintenance",
        "active": 0,
        "max": 1,
        "queued": 0,
        "maxQueueDepth": 4
      }
    ],
    "capacity": {
      "processClass": "app",
      "poolMax": 20,
      "approvedConnections": 100,
      "reservedAdminHeadroom": 5
    },
    "generatedAt": "2026-07-14T00:00:00.000Z"
  },
  "meta": {}
}
```

`status` is computed: `unhealthy` if the DB is unreachable or the breaker is
`open`; `degraded` if the breaker is `half_open` or some work class is full
(`active >= max`) with a non-empty queue; otherwise `healthy`. This endpoint
only reports aggregates (counts/booleans), **never** tenant data or query
contents — the DB check is done with a single `SELECT 1` directly using
`getDatabaseClient()` (not `withTenant`, because this endpoint is not
tenant-scoped), wrapped in try/catch so that a DB outage does not make the
health check itself crash.

`maxQueueDepth` and the `capacity` block only report the CONFIGURATION numbers
of this process itself (not a cross-instance aggregate — one process does not
know about other instances) — for cross-instance validation before scale-out,
see
[`database-capacity-runbook.md`](database-capacity-runbook.md) (the
`bun run database:capacity:check` runs that validation on demand).

## 6. Domain event `database.pool.saturated`

Documented in the AsyncAPI file under the "DB Connectivity" category. **There
is no real pub/sub dispatcher yet** for any domain event in this repo — the
concrete producer of this event is the structured log line
`database.pool.saturated` written by `withTenant` through
`src/lib/logging/logger.ts`, the same as every other AsyncAPI event, which at
this foundation stage is only a documented contract.

## 7. PgBouncer (transaction mode) — example configuration

The example PgBouncer configuration lives in one canonical place,
[`../../deploy/pgbouncer/pgbouncer.ini.example`](../../deploy/pgbouncer/pgbouncer.ini.example)
— this section is only a short excerpt; do not duplicate its full contents
here so that there are not two copies that can drift apart over time:

```ini
; pgbouncer.ini.example (excerpt — see the full file at the link above)
[databases]
awcms = host=127.0.0.1 port=5432 dbname=awcms

[pgbouncer]
pool_mode = transaction
default_pool_size = 20 ; aligned with this application's DATABASE_POOL_MAX
```

PgBouncer is **optional** — the default LAN-first topology (one app server +
PostgreSQL, see the root `docker-compose.yml` and
[`deployment-profiles.md`](deployment-profiles.md)) does not need it; the
`pgbouncer` service in compose is gated behind Docker Compose `profiles` so it
is only active when explicitly requested.

A pinned-image Compose example (PgBouncer only, no PostgreSQL) is at
[`../../deploy/pgbouncer/docker-compose.yml`](../../deploy/pgbouncer/docker-compose.yml).
The application joins its network and the WEB role's `DATABASE_URL` points at
PgBouncer. `WORKER_DATABASE_URL` must NOT: scheduled jobs (`runJob`) hold a
session-level advisory lock and refuse to run through PgBouncer (see the
`Session state` bullet below). `SETUP_DATABASE_URL` is a one-time bootstrap
connection and is better kept direct as well.

### Transaction bounds of the primary roles (`sql/190`)

`statement_timeout` ends one STATEMENT. It says nothing about a transaction that
ran a fast statement and then sat there — waiting on external I/O inside the
transaction, or abandoned after the client went away — holding a pool slot, the
row locks it took and its work-class slot.

Since `sql/190` (Issue #1975) both primary roles carry their own bounds, applied
by the server when a session LOGS IN as the role:

_Columns:_ Role — `idle_in_transaction_session_timeout` — `transaction_timeout` — `statement_timeout` (floor)

- **`awcms_app`:** 30 s — 120 s — 60 s
- **`awcms_worker`:** 30 s — 600 s — 300 s

These are backstops against a transaction that will never finish, deliberately
far above any legitimate one: a backstop that trips on healthy work is a new
outage, not a fix. Latency stays controlled per statement by
`DATABASE_STATEMENT_TIMEOUT_MS` (15 s), which the client sends as a startup
parameter and which therefore wins over the role-wide floor above.

`transaction_timeout` needs PostgreSQL 17 or newer. The three dedicated job
roles carry tighter bounds of their own (`sql/428`, `sql/437`, `sql/479`:
15 s idle, 30 s per transaction), because every transaction they open is a short
claim or finalise step.

`bun run security:readiness` pins all six values and reports a per-database
override of any of them, which would take precedence over the reviewed
role-wide value. The check is a `warning`, so a database that has not yet
applied `sql/190` does not block a release.

### What `DATABASE_PGBOUNCER=true` changes, and why it is RLS-safe

Verified on 12 November 2026 against PgBouncer 1.25 in `pool_mode =
transaction` with PostgreSQL 18.6 and Bun 1.4.4, and again on 24 December 2026
against PgBouncer 1.26.1 with PostgreSQL 18.7 and Bun 1.4.5, through the production
`getDatabaseClient()` and `withTenantOrThrow` (`bun run
database:pgbouncer:verify` repeats it):

_Columns:_ Concern — Behaviour

- **Prepared statements:** `prepare: false` is set automatically. Bun then sends unnamed statements, which PgBouncer can route per transaction; parameterized queries (`` sql`... ${value}` ``) work. Named prepared statements are not used, so PgBouncer's `max_prepared_statements` stays `0`.
- **`SET LOCAL app.current_tenant_id` (the RLS tenant GUC):** Safe. `withTenant` runs `sql.begin(...)`, so `BEGIN`, the `SET LOCAL`, every query and `COMMIT` stay on ONE backend connection (PgBouncer pins a server for the whole transaction) and `SET LOCAL` reverts at `COMMIT`/`ROLLBACK`. 200 interleaved transactions for two tenants on 5 backend connections saw 0 foreign rows and 0 foreign GUC values; outside a transaction the GUC is the role's fail-closed default and no rows are visible.
- **`statement_timeout`:** **Changed.** Without PgBouncer it is a connection startup parameter. PgBouncer rejects it (`unsupported startup parameter: statement_timeout`) and the pool never opens, so under `DATABASE_PGBOUNCER=true` it is not sent at connect time and `withTenant` runs `SET LOCAL statement_timeout` in each transaction instead (value of `DATABASE_STATEMENT_TIMEOUT_MS`, default 15 s). A query run outside `withTenant` has no timeout from the app; since `sql/190` the role default is shipped (60 s for `awcms_app`, 300 s for `awcms_worker`) as a FLOOR for sessions that set none of their own, not as the per-statement budget — raise or lower it per deployment with `ALTER ROLE awcms_app SET statement_timeout = ...` if 60 s is wrong for yours. Do not name `statement_timeout` in `ignore_startup_parameters` or `track_extra_parameters`: the first silently drops the timeout, and both hide PgBouncer from the job check in the next item.
- **Session state:** Not available in transaction mode. Application code must not use a plain `SET`, session-level advisory locks, `LISTEN`/`NOTIFY` subscriptions or `WITH HOLD` cursors on this profile. `withTenant` is compatible. The job runner's lock is NOT transaction-scoped: `runJob`/`acquireAdvisoryLock` (`src/lib/jobs/advisory-lock.ts`) hold a SESSION-level `pg_try_advisory_lock` on one reserved connection for the whole run, which is correct only on a direct PostgreSQL connection. Behind transaction pooling the lock can leak on one backend while the unlock lands on another (duplicate runs, or every later run skipped), silently. Since Issue #1973 `runJob` therefore **fails closed**: it refuses to run (status `failed`, classified `not_retryable`, exit code 1, no database work) when the worker connection is pooled, and `bun run config:validate` fails for the same configuration. **Workers must use `WORKER_DATABASE_URL` pointing directly at PostgreSQL; the web role may keep using PgBouncer.** Detection: when `WORKER_DATABASE_URL` is set, the worker is pooled only if that URL targets port 6432 or a `pgbouncer*` host (the process-global `DATABASE_PGBOUNCER` flag describes the web role and is ignored); when it is not set, the worker falls back to `DATABASE_URL` and is pooled if `DATABASE_PGBOUNCER=true` or that URL looks like PgBouncer. A PgBouncer at any other address is found by asking it: under `DATABASE_PGBOUNCER=true` a job that takes the lock first opens one extra connection that sends `statement_timeout` at connect time, and closes it again. PostgreSQL accepts it, PgBouncer refuses it (in session mode too), and the job is then refused in the same way. `config:validate` opens no connection and does not see that case; `bun run database:pgbouncer:verify` checks that your PgBouncer refuses it. Rule and rationale: `src/lib/database/worker-pooler-guard.ts`. App-role jobs: three scheduled jobs (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`) deliberately use the app client, not the worker client (ADR-0147/0160/0148; the worker role lacks their grants and two of them run with the worker connection string withheld), so they take the job lock on the app connection. `client.ts` marks the app pool as pooled under `DATABASE_PGBOUNCER=true`, so on that topology these jobs open `getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)` instead (Issue #2102): with `DATABASE_PGBOUNCER=true` and a non-blank **`APP_DIRECT_DATABASE_URL`** (a DIRECT PostgreSQL URL for the same `awcms_app` login, not PgBouncer) they use a separate direct pool, which is not marked pooled and still passes through the endpoint check (a URL on port 6432 or a `pgbouncer*` host is refused); without `DATABASE_PGBOUNCER=true` they use the ordinary app client and the variable is ignored; **with the flag on and the variable missing or blank they are refused, fail closed, `not_retryable`, and `bun run config:validate` fails** with a message that names the variable and the three jobs, never a URL. `APP_DIRECT_DATABASE_URL` is a credential: `ops/run-job.sh` copies it from the web container only into these three jobs (`CENTRAL_JOB_SCOPED` in `scripts/jobs-env-allowlist.ts`, generated into `ops/awcms-jobs.env-scoped`), no other job receives it, and it is never logged. Upgrade impact: a `DATABASE_PGBOUNCER=true` deployment that already set `WORKER_DATABASE_URL` must now also set `APP_DIRECT_DATABASE_URL`, otherwise these three jobs refuse to run (they already did since #1973) and `config:validate` fails. Moving their lock to the worker connection would need the worker URL those jobs deliberately withhold, and the role is not changed. The remaining session-level lock call sites are justified exceptions: `acquireAdvisoryLock` itself (guarded) and `scripts/db-migrate.ts` (the migration runner connects directly as the owner role).
- **Direct deployments (`DATABASE_PGBOUNCER` unset/`false`):** Unchanged: prepared statements on, `statement_timeout` sent at connect time, no extra statement per transaction.

If `database:pgbouncer:verify` stops with
`invalid input syntax for type uuid: ""`, PgBouncer still holds connections from
before the migration that gave the role its defaults. Restart PgBouncer and run
it again.

Not verified: the full Postgres-backed integration suite
(`bun test tests/integration/`) through PgBouncer. Its harness opens its own
dedicated connections to an ephemeral database, so it cannot be repointed at
PgBouncer without changing the harness; the RLS isolation proof above uses the
production client path instead. A CI job that runs `database:pgbouncer:verify`
against a PgBouncer service container is possible follow-up work.

## 8. Deployment-aware capacity

Sections 1-7 above protect ONE process. The approved PostgreSQL/PgBouncer
capacity applies to the ENTIRE fleet of instances.
`src/lib/database/capacity-config.ts` holds the model (instance count per
process class, pool budget, PgBouncer capacity, approved connection budget,
admin headroom) used by `GET /api/v1/database/pool/health`'s `capacity` field
and by `recordGauge` (`db_pool_capacity_*`), and `bun run
database:capacity:check` runs it on demand: instances x per-process pool size
plus reserved headroom against `max_connections`, or against the PgBouncer
limits when `DATABASE_PGBOUNCER=true`. It fails (exit 1) when the budget is
exceeded at the configured max instance counts. Run it before adding an
instance; there is no `production:preflight` script yet, so it is a manual
step. Full detail:
[`database-capacity-runbook.md`](database-capacity-runbook.md) (formulas,
worked examples, the saturation/connection-storm incident SOP).

## Gaps not yet closed

- The circuit breaker is hard to trigger live without a representative way to
  force database connection failures; its primary verification is the unit
  test (`tests/database-pooling.test.ts`), not a live scenario.
- Work-class saturation at the HTTP level is hard to observe deterministically
  because requests tend to finish faster than manual observation.
- Job workers used to be listed here as "not yet runtime-gated through
  `work-class.ts`'s concurrency gate". That is **wrong and was wrong for some
  time**: they open their transactions through `withTenantOrThrow`, which
  acquires a work-class slot exactly as a request does. What was genuinely
  missing — seven scripts passing no class, so their transactions queued as
  `interactive` — is finding D11, now closed and gated. See
  `database-capacity-runbook.md` §Jobs and the concurrency gate.
- There is no real ERP domain endpoint exploiting the work-class
  classification above yet — revalidate the classification once the first
  finance/inventory/payroll module is implemented.
