🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Domain Event Runtime

Transactional, versioned domain-event **outbox** and **dispatcher**.
Provider-neutral, generic, multi-consumer infrastructure: one published
event can fan out to **many** registered consumers, with explicit
per-aggregate/order-key ordering (never a global total order), exponential
backoff, dead-letter handling, and operator-safe replay.

Ported from the proven `domain-event-runtime` module in awcms-mini and
adapted to this repo's `awcms_` prefix convention and available foundation
modules.

## What it provides

- **Outbox producer** — `application/append-domain-event.ts`'s
  `appendDomainEvent(tx, tenantId, input)`: a producer calls this **inside
  its own business transaction** (ADR-0006 compliant — plain DB writes only,
  no external I/O), so the event row and its per-consumer delivery rows
  commit atomically with the source state change. A rolled-back source
  transaction produces no dispatchable event by construction.
- **Versioned event-type registry** — `domain/event-type-registry.ts`:
  `appendDomainEvent` refuses to persist an event whose
  `(eventType, eventVersion)` is not listed here, stopping silent drift from
  the published AsyncAPI contract.
- **Descriptor-declared consumer registry** (ADR-0134) —
  `infrastructure/consumer-registry.ts` BUILDS the registry from every
  module's own `domainEventConsumers` (`ModuleDescriptor`, see
  "Declaring a consumer" below); it imports no consumer, so the owning
  module depends on the runtime and never the reverse. Still reviewed
  source code, never database state, so the full fan-out for any event
  type is knowable from source alone. Fan-out is decided at **publish**
  time. An invalid set (duplicate name, a subscription to an event no module
  publishes) makes the build throw and fails
  `bun run domain-events:consumers:check`.
- **Dispatcher** — `application/dispatch-domain-events.ts`
  (`bun run domain-events:dispatch`, built on the shared worker runner
  `src/lib/jobs/job-runner.ts`): claims, executes, and finalizes due
  deliveries per registered consumer, per tenant, with head-of-line ordering
  per `order_key`, exponential backoff, and dead-letter transitions.
- **Idempotent consumers** — `application/consumer-effect.ts`'s
  `applyConsumerEffectOnce` guarantees a consumer's side effect runs at most
  once per `(consumer, event)` even under legitimate redelivery
  (at-least-once, never exactly-once). The registry applies it for you
  (ADR-0134): a consumer's `handle` is the side effect, wrapped by default.
- **Operator-safe replay** — `application/delivery-replay.ts`:
  permission-gated, reason-required, `Idempotency-Key`-guarded, audited, and
  refuses to replay against an incompatible consumer schema.
- **Pause/resume** — `application/consumer-state-directory.ts`: per
  `(tenant, consumer)` pause flag, checked by the dispatcher before claiming.
- **Optional broker adapter port** — `infrastructure/broker-adapter-port.ts`:
  a seam for future out-of-process delivery. No external broker is required
  or registered by default; PostgreSQL/in-process dispatch is the only
  implemented path, so offline/LAN deployments are unaffected.

## Reference event and consumers

This foundation module ships exactly **one** self-contained reference event
type, `awcms.domain-event-runtime.sample.recorded`, and **two**
representative consumers, to exercise the full mechanism end-to-end:

1. `logging.sample_event_audit_projector` — a same-process cross-module
   consumer that projects the event into the `logging` module's audit trail
   via `recordAuditEvent`.
2. `domain_event_runtime.activity_rollup_projector` — a self-contained
   read-model projection maintaining the per-tenant/day/event-type rollup
   table `awcms_domain_event_activity_daily`.

Both are declared in this module's own `module.ts`. A third,
`reporting.event_activity_projector`, is declared by `reporting`
(the same event, a projection into `awcms_reporting_projection_metrics`).
Their names key delivery rows and the effect ledger, so they are pinned by
`bun run domain-events:consumers:check` and must never be renamed.

## Declaring a consumer (ADR-0134)

In the module that OWNS the behaviour — never in this module:

```ts
// src/modules/<owner>/module.ts
dependencies: ["domain_event_runtime", /* ... */],
events: { /* the producer module lists its event in publishes */ },
domainEventConsumers: [
  {
    name: "<owner>.<role>",              // globally unique, durable: never rename
    description: "...",
    eventTypes: ["awcms.<ns>.<aggregate>.<action>"], // must be in some module's events.publishes
    eventVersions: ["1.0"],
    // idempotency defaults to "runtime_effect_once": `handle` IS the side effect
    handle: async (tx, event, ctx) => {
      const { apply } = await import("./application/my-projection"); // lazy: keep the descriptor import-light
      await apply(tx, ctx.tenantId, event);
    }
  }
]
```

- The event type must also be in `domain/event-type-registry.ts` (and the
  AsyncAPI channel) before anything can publish it; that catalogue is still a
  hand-written list in this module (a follow-up in ADR-0134).
- **Do not call `applyConsumerEffectOnce` in `handle`.** The registry already
  claims the `(tenant, name, event)` marker; a second claim finds it taken and
  silently skips your effect. The gate refuses the call anywhere else in `src/`.
- A consumer that owns its idempotency (a natural-key upsert, its own inbox
  table) declares `idempotency: "self_managed"` with a non-empty
  `idempotencyRationale`. Emitted-once is not handled-once: say why a redelivery
  cannot duplicate the effect.
- Every declared consumer runs, whatever its module's `status` and whatever a
  tenant's module toggle says (ADR-0134 §4): excluding any would strand
  pending deliveries and drop events.
- Tests that need a deliberately failing consumer use
  `registerDomainEventConsumerForTests` / `resetDomainEventConsumersForTests`.

## HTTP surface (`/api/v1/domain-events`)

| Method & path                   | Permission          | Notes                                            |
| ------------------------------- | ------------------- | ------------------------------------------------ |
| `GET /events`                   | `events.read`       | Bounded list, redacted payload projections only. |
| `GET /events/{id}`              | `events.read`       | Redacted payload projection only.                |
| `GET /deliveries`               | `deliveries.read`   | `status=dead_letter` is the DLQ view.            |
| `GET /deliveries/{id}`          | `deliveries.read`   | Single-record DLQ inspection with joined event.  |
| `POST /deliveries/{id}/replay`  | `deliveries.replay` | Reason-required, `Idempotency-Key`, audited.     |
| `GET /consumers`                | `consumers.read`    | Registry + pause state + backlog counts.         |
| `POST /consumers/{name}/pause`  | `consumers.manage`  | Reason-required, audited (naturally idempotent). |
| `POST /consumers/{name}/resume` | `consumers.manage`  | Audited (naturally idempotent).                  |

All endpoints are tenant-scoped, guarded by default-deny ABAC
(`authorizeInTransaction`), and run inside `withTenant` so RLS enforces
tenant isolation at the database layer.

### The outbox surface is tenant-wide (Issue #1820 L6, ADR-0183 section 5)

Seven routes are a tenant-wide operator surface: `GET /events`,
`GET /events/{id}`, `GET /deliveries`, `GET /deliveries/{id}`, the replay,
`POST /consumers/{name}/pause` and `POST /consumers/{name}/resume`. The first
five answer with events or deliveries that carry aggregate ids (a lead, a
pipeline, a stage, an owner) of every module and brand, and most event types
name no pipeline, so they cannot be confined row by row; pause and resume act
for every brand and the pause answer carries every brand's counts.

After the route's own permission check, a **business-scope-confined** caller (an
active non-tenant assignment, one that has not started yet, or the key held only
through a scoped grant) is refused `403 SCOPE_CONFINED` and a decision-log row is
written (`application/confined-caller-guard.ts`, `authorizeOutboxReader`); a
tenant-wide holder is unchanged, and the redaction and payload projections are
untouched. The answer is decided before anything the caller named is read, and
every input check of these routes (status, search, limit, cursor, reason, id)
runs after it, so a missing id, an existing id, a filter, a malformed cursor, a
bogus status and a bad limit all answer the same status, body and headers. A
caller without the key still hears `ACCESS_DENIED`. The log of a confined refusal
holds the key's own allow row and then one deny row naming the scope reason
(`business_scope_unresolved`, resource type `domain_event`). A confined person
who must inspect the outbox is given a tenant-wide grant of the key.
`GET /consumers` is not guarded (counts only, by design).

The admin page asks the same question for its events and deliveries panels and
for the pause and resume buttons, and shows a short notice instead of a blank
page when it withholds panels (the consumers panel carries counts and no event,
so it is unchanged). `CRM_LEADS_SCOPE_ENFORCED=false` is the one fail-open
rollback switch (ADR-0183 Owner decision 3).

## Admin UI (`/admin/domain-events`)

`src/pages/admin/domain-events.astro` (ADR-0051) — the operator console for
the table above: the consumer registry with pause state and backlog counts
(pause/resume), the delivery list filtered by status/consumer/event type with
replay on dead-lettered rows, and the outbox itself with a payload inspector.
All five permissions are driven from this one page. Reads go through this
module's own application functions inside one `withTenantOrThrow`; every
mutation posts to the endpoint above.

The idempotency split in the table is reproduced exactly by the screen, and
`tests/admin-domain-events-page-contract.test.ts` pins it: `replay` sends an
`Idempotency-Key` because each call does new work, while `pause` and `resume`
send none because they are naturally idempotent. Sending a key to `pause`
would imply a replay contract that endpoint does not have; omitting it on
`replay` would render a button that always fails.

## Data model (migration `009`)

Tenant-scoped, RLS tenant-isolated tables:

- `awcms_domain_events` — the append-only outbox.
- `awcms_domain_event_deliveries` — per-(event, consumer) retry/DLQ state.
- `awcms_domain_event_consumer_effects` — generic per-consumer idempotency
  marker.
- `awcms_domain_event_consumer_state` — per-(tenant, consumer) pause flag.
- `awcms_domain_event_replays` — append-only replay audit trail; a row is archived, then deleted, after 180 days (`sql/1590`, Issue #1397).
- `awcms_domain_event_activity_daily` — reference read-model rollup.

The same migration also introduces the generic `awcms_idempotency_keys`
store, since this module's replay endpoint is the first high-risk mutation in
this repo to require the standard `Idempotency-Key` wrapper.

### Retention of `awcms_domain_events` and its deliveries (Issues #468, #1694)

The outbox is append-only for the request role (`sql/409`); the retention job is
the one narrow exception. Two jobs, in this order, both daily and off-peak:

1. `bun run domain-events:deliveries:purge` (03:25) deletes settled
   (`delivered`/`skipped`) delivery rows 120 days after they settled, never a
   `dead_letter` one and never one a replay names. The window cannot be set below
   90 days (`DELIVERY_MIN_RETENTION_DAYS`).
2. `bun run domain-events:events:purge` (03:50, descriptor
   `domain_event_runtime.events`, delegated) deletes an event when **no delivery
   row names it** and it was **recorded more than 120 days ago**.

Owner decision of 10 December 2026. An event is _settled_ when every delivery is
`delivered` or `skipped`, none is `dead_letter` or pending, and no replay names
one. It is deleted 90 days after its last delivery settled and only after its own
deliveries were deleted, so in practice about 120 days after it settled. The
rule needs no status list: pending, dead-lettered and replayed deliveries are
never purged, so their event always has a delivery row and stays. The "90 days
after settling" clause is guaranteed by the delivery purge's 90-day minimum; the
120-day floor on `recorded_at` covers an event that never had a delivery row.
Fan-out is not deferred (`appendDomainEvent` writes the event and its deliveries
in one transaction), so an event with no delivery row is final, never "not yet
fanned out".

- **Database floor (`sql/993`).** `awcms_worker` alone has DELETE, bounded per
  row by a RESTRICTIVE policy and a `BEFORE DELETE` trigger (both: age over 120
  days and no delivery row). `awcms_app` still cannot UPDATE, DELETE or TRUNCATE.
  `security:readiness` pins the grant, policy and trigger. The worker cannot go
  outside the floor even with raw SQL.
- **Tenants.** The job covers EVERY tenant that has rows, suspended or inactive
  included (no `status = 'active'` filter; the delivery purge no longer filters
  either), and skips a tenant under a legal hold on `domain_event_runtime.events`.
  A failing tenant is counted, the others still run, and the exit code is
  non-zero. `--dry-run` counts and writes nothing.
- **Payload.** `payload` is held: its personal-data content is unknown, so no
  PII-free claim is made and there is no per-column anonymisation. The row
  policy applies to the whole row.
- **Replication (ADR-0077).** `SYNC_REPLICABLE_EVENT_TYPES` is empty today. When
  it is not, an event of a listed type is kept while any active sync node of the
  tenant has not pulled it yet (`last_pull_sequence < event_sequence`); a node
  that stops pulling pins them until an operator marks it `inactive`. There is
  deliberately **no cap** on how long a stalled node can pin events while the
  list is empty (nothing is pinned today). **A cap must be decided before any
  event type is added to `SYNC_REPLICABLE_EVENT_TYPES`**; a node re-activated
  after its events were purged needs a full resync.
- **What reads the outbox after the window.** Reporting's event-activity rebuild
  and the omnichannel conversation rebuild (window 365 days) read this table
  directly: a rebuild only sees events that still exist (about 120 days), so
  neither can recreate older history. Nothing keeps a cursor into it.
- **A new foreign key into `awcms_domain_events`** must be added to the purge's
  `NOT EXISTS` list; an integration test reads the catalogue and fails otherwise.

### Retention of `awcms_idempotency_keys` (Issue #1034)

Rows are a replay cache, not a record, and since ADR-0145 each carries a
pseudonymous `actor_key` (`user:<tenant_user_id>`) plus a cached
`response_body` that can echo personal data. They are therefore purged:

- Descriptor `domain_event_runtime.idempotency_keys` (hard delete by
  `created_at`), run by the generic engine behind
  `bun run data-lifecycle:archive-purge` (daily, already in the crontab).
  `sql/276` grants `awcms_worker` `SELECT, DELETE` on the table.
- **Default 30 days**, tenant-configurable between 7 and 90. The floor is well
  above the 24-hour deploy-straddle guard on `legacy:unscoped` rows (ADR-0145),
  and 30 days is the longest retry window that is still sensible. The first run
  after upgrade deletes the accumulated backlog in bounded batches; preview with
  `bun run data-lifecycle:archive-purge --dry-run`.
- Subject data: the table is classified `unreachableBySubject`
  (`exportable: false`, `retain_under_obligation`). `actor_key` is a prefixed
  text value the uuid-equality planner cannot match, and erasing a row would let
  a retry run the mutation twice, so the exposure is bounded by the retention
  window instead. The personal data a response echoes is exported and erased
  from its own table. `actor_key` and `response_body` are never exported.

## Dispatcher operations

`bun run domain-events:dispatch` — claim/execute/finalize due deliveries for
every active tenant and every registered consumer **except** those declared
`requiresEmailRing: true`. Recommended schedule: every 30–60 seconds via
cron/systemd timer. Pure PostgreSQL/in-process operation (no external network
egress); safe in offline/LAN deployments. Supports `--dry-run` (read-only
backlog preview) and `--json-output=<path>`. It holds no e-mail recipient-hash
ring and installs a ring source that throws, so a consumer that reaches the ring
without being marked fails, retries and dead-letters visibly. It publishes the
backlog and oldest-pending gauges of EVERY consumer, so a marked consumer whose
job is not scheduled shows as stalled.

`bun run domain-events:dispatch-email` (Issue #1869, ADR-0179 section 2) — the
same loop over the consumers declared `requiresEmailRing: true` and nothing
else; today `hr_workforce.attendance_correction_settler`, whose handler enqueues
the requester's outcome e-mail. It is the only dispatcher whose environment holds
`EMAIL_RECIPIENT_HASH_KEYS` (job-scoped), installs the ring source, and refuses
to start when `EMAIL_ENABLED=true` with no usable ring (the work stays pending).
Schedule it with the same cadence as `domain-events:dispatch`: a deployment that
schedules only the first never runs the marked consumers (their deliveries stay
pending, none is lost). The two jobs drain disjoint consumer sets, so they never
contend for a row, a pause flag or an ordering key (all per tenant and consumer
name), and each has its own advisory lock. The marker is held to the code by
`bun run domain-events:consumers:check`: a consumer whose handler statically
reaches the keyed recipient hash must carry it, and a marked consumer that
cannot reach it is refused. A consumer paused from the console is paused for
whichever job runs it.
