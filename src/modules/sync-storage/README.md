🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Sync Storage

Offline-first synchronization foundation ported from awcms-mini's proven
`sync-storage` module. Provides HMAC-authenticated node-to-node event exchange
(outbox/inbox), optimistic-concurrency conflict tracking, and an object sync
upload queue with an internal dispatcher. See the skill `awcms-sync-hmac` and
docs `08_sop_operasional_user_guide.md` / `10_template_kode_coding_standard.md`.

## Scope — Outbox/Inbox

- `awcms_sync_nodes` — sync node registration per tenant (`node_code` unique
  per tenant), status active/inactive, checkpoint (`last_pull_sequence`),
  `last_pushed_at`/`last_pulled_at`. Nodes auto-register on first contact.
- ~~`awcms_sync_outbox`~~ — **RETIRED** by
  [ADR-0077](../../../docs/adr/0077-one-outbox-sync-pull-reads-domain-events.md)
  (`sql/099`). It never had a producer, and the question it raised was not how
  to fill it but whether a second outbox should exist at all when
  `awcms_domain_events` already is one. `POST /api/v1/sync/pull` now reads
  `awcms_domain_events`, filtered by an explicit allow-list of replicable event
  types (`domain/sync-replication.ts`) that **ships empty** — so the endpoint
  still answers with an empty list, but now because of a policy written in one
  place rather than a missing wire.
- `awcms_sync_inbox` — events received from other nodes via push, stored with
  status `received` (this foundation has no domain module to actually "apply"
  the events — a derived app processes them).
- `awcms_sync_push_batches` — idempotency ledger keyed
  `(tenant_id, node_id, batch_id)`; a push replayed with the same `batch_id`
  is treated as success without reprocessing its events.
- Endpoints `POST /api/v1/sync/push`, `POST /api/v1/sync/pull` (**empty until an
  event type is declared replicable** — see above), `GET /api/v1/sync/status`.

Schema: `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`.

## Scope — Conflict tracking

- `awcms_sync_aggregate_versions` — server's last-known version per
  `(aggregate_type, aggregate_id)`, used by the generic optimistic-concurrency
  conflict evaluator (no domain knowledge of what the aggregate represents).
- `awcms_sync_conflicts` — immutable conflict records (core facts — node,
  batch, aggregate, conflict type, payload — never change after creation; only
  the resolution columns are filled once, at resolve time). Two generic
  conflict types:
  - `missing_base_version` — the aggregate already has a version
    (`current_version > 0`) but the pushed event carries no `baseVersion`.
  - `version_mismatch` — the sent `baseVersion` differs from the server's
    current version.
- `POST /sync/push` records conflicting events into `sync_conflicts` (not
  `sync_inbox`) and does **not** advance the aggregate version; the response
  adds a `conflicted` count.
- `GET /sync/conflicts` (filter `?status=open|resolved`) and
  `POST /sync/conflicts/{id}/resolve` — unlike the other sync endpoints these
  are **session-authenticated** (bearer token or SSR cookie), not HMAC,
  because conflict resolution is a human decision, not a node action.
  Guarded by `sync_storage.conflict_resolution.read`/`.approve`. Resolving an
  already-`resolved` conflict is rejected with `409`. Resolution is audited.

Schema: `sql/011_awcms_sync_storage_conflict_schema.sql`.

## Scope — Object sync queue

- `awcms_object_sync_queue` — queue of local objects (e.g. receipt/attachment
  files) awaiting upload to object storage. Unique `(tenant_id, node_id,
object_key)` — re-enqueuing the same `objectKey` upserts (not duplicates):
  `local_path`, `checksum_sha256`, `byte_size`, `requires_upload` are updated
  and the row is reset to `status='pending'`.
- `requires_upload` is set from `R2_ENABLED` at enqueue time. Enqueue itself
  never calls the provider — it is a data flag, not a network trigger
  (ADR-0006). The default driver is local (`STORAGE_DRIVER=local`,
  `LOCAL_STORAGE_PATH`); R2 is optional and never required.
- Endpoint `POST /api/v1/sync/objects` — body
  `{ objects: [{ objectKey, localPath, checksumSha256, byteSize }] }`, upsert
  per object, response `{ queued: <count> }`.
- Endpoint `GET /api/v1/sync/objects/status` — the calling node's non-`sent`
  entries (pending+failed), limit 100.
- Pure domain logic in `domain/object-queue.ts`: `verifyObjectChecksum`
  (plain string equality — a checksum is not a secret), `evaluateObjectRetry`
  (exponential backoff `2^retryCount` minutes, capped at
  `OBJECT_SYNC_MAX_RETRY_DELAY_MINUTES=60`, ineligible once
  `retryCount >= OBJECT_SYNC_MAX_RETRIES=5`), and
  `validateObjectSyncEnqueueRequestBody`.

Schema: `sql/012_awcms_object_sync_queue_schema.sql`.

## Authentication differs from other endpoints

The node-to-node endpoints (`/sync/push`, `/sync/pull`, `/sync/status`,
`/sync/objects`, `/sync/objects/status`) are machine-to-machine and do **not**
use bearer token/session. They authenticate via HMAC headers
(`X-AWCMS-Node-ID`, `X-AWCMS-Timestamp`, `X-AWCMS-Signature`,
`X-AWCMS-Signature-Version`) with a single deployment-wide secret from the
environment (`AWCMS_SYNC_HMAC_SECRET`), verified with a timing-safe compare
against a max skew (`AWCMS_SYNC_MAX_SKEW_SEC`, default 300s) for anti-replay.
`X-AWCMS-Tenant-ID` is required for tenant isolation.

### Signature versions (security advisory GHSA-c972-3q5p-g3h4)

- **v2 (canonical)** — `HMAC-SHA256("v2:<tenantId>:<nodeCode>:<timestamp>:<body>")`.
  The tenant and node are **inside** the signed material, so a signature minted
  for one tenant no longer verifies when `X-AWCMS-Tenant-ID` is swapped to
  another tenant. Nodes send `X-AWCMS-Signature-Version: 2`. This is the
  canonical scheme, mirrored across awcms, awcms-mini, and the `awcms-sync-hmac`
  skill. `tenantId` **must be a UUID** and this is enforced at the v2 boundary
  (audit finding L1): because `nodeCode` may contain `:` (schema `node_code
text`), a non-UUID `tenantId` would make the tenant/node boundary ambiguous
  (`v2:A:x:y:…` matches both `tenantId="A", nodeCode="x:y"` and `tenantId="A:x",
nodeCode="y"`). A UUID is a fixed 36 chars with no `:`, so the boundary is
  unambiguous; `computeSyncSignatureV2` throws and `verifySyncSignatureV2` fails
  closed on a non-UUID tenant. The material format is unchanged (`nodeCode` is
  not constrained), so this is transparent to existing nodes.
- **v1 (legacy, VULNERABLE)** — `HMAC-SHA256("<timestamp>.<body>")`, used when no
  `X-AWCMS-Signature-Version` header is sent. Neither tenant nor node is bound,
  so it is **cross-tenant forgeable** and is kept only so already-deployed nodes
  keep working during migration. It is accepted while `SYNC_HMAC_ALLOW_LEGACY`
  is not `false` (env, default allow). **Set `SYNC_HMAC_ALLOW_LEGACY=false` once
  every node has moved to v2 to reject v1 and close the cross-tenant hole
  completely.** The advisory is only fully closed when legacy is disabled AND
  every node is on v2.

Endpoints return `403` when `AWCMS_SYNC_ENABLED` is not `true`, and `403` for
any node whose status is not `active`. First-contact nodes now auto-register
`inactive` (advisory GHSA-c972-3q5p-g3h4) — an admin must approve them via
`PATCH /api/v1/sync/nodes/{id}` (`status: "active"`) before they can push/pull.
This quarantines a forged first-contact node id for another tenant. Nodes
already `active` are unaffected; deactivating a node via the admin endpoint
takes effect immediately across push/pull/status/objects.

## Admin surfaces (session-authenticated)

- `GET /api/v1/sync/nodes` + `PATCH /api/v1/sync/nodes/{id}` — list nodes and
  activate/deactivate/rename (guarded by `sync_storage.node_management.*`,
  audited).
- `GET /api/v1/sync/object-queue` (filter `?status=`, keyset pagination
  `?cursor=`/`nextCursor`) — tenant-wide, all-nodes admin view, distinct from
  the node-scoped HMAC `GET /sync/objects/status`. Guarded by
  `sync_storage.object_queue.read`.
- `POST /api/v1/sync/object-queue/{id}/retry` — manual override of the
  automatic backoff schedule: resets a `failed` entry back to `pending`
  (`pending`/`sent` rejected with `409`). Guarded by
  `sync_storage.object_queue.retry`; audited. It is a nudge to the automatic
  schedule, not a destructive action, so `isHighRiskAction("retry")` is false.

### Admin UI (`/admin/sync`)

`src/pages/admin/sync.astro` (ADR-0051) — the operator console for the three
surfaces above: the node list with activate/deactivate, the conflict list with
the three resolutions, and the object queue with retry on `failed` entries.
All six of this module's permissions are driven from this one page. Reads go
through `application/sync-directory.ts` inside one `withTenantOrThrow` — the
"future `/admin/sync` SSR page" that file's own header comment has always
named.

`fetchSyncConflicts` was added there in the same change and `GET
/api/v1/sync/conflicts` now calls it too; the query used to be inline in that
route, which was fine while it was the only reader.

**None of the three mutations sends an `Idempotency-Key`**, because none of the
endpoints requires one: all three are naturally idempotent state transitions
rather than requests that do fresh work per call. `tests/admin-sync-page-contract.test.ts`
pins that in both directions, so an endpoint that later starts requiring a key
turns the screen's contract red instead of failing silently at runtime.

## The two strings a node supplies, and their boundaries

`POST /api/v1/sync/objects` takes `localPath` and `objectKey` from the node. Both
are used by the SERVER — the first in `Bun.file(...)` by the cron dispatcher, the
second as the object-storage destination — so both are confined (finding A7).

- **`localPath`** must be a relative path inside `OBJECT_SYNC_LOCAL_ROOT_PATH`
  (default `./var/object-sync`, doc 18). Checked at the enqueue boundary so a
  refusal never becomes a queue row, and again in
  `infrastructure/object-storage-uploader.ts` beside the syscall, because rows
  queued before that check exists are still in the table. A refusal reports one
  sentence to the node and the specific rule to the server log: telling a client
  which rule it broke is most of what an existence oracle needs.
- **`objectKey`** must be slash-separated segments of `[A-Za-z0-9._-]`, each
  starting with a letter or digit. The destination written to storage is
  `<tenantId>/<objectKey>`, applied at PUT time rather than stored — so no
  migration, and the key a node reads back from `/sync/objects/status` is the one
  it sent. Without the prefix one node could name another tenant's key, and an
  S3/R2 PUT to an existing key is an overwrite.

The HMAC node protocol (`push`/`pull`/`objects`/`status`) has **no controls on
this page and will not get any** — those authenticate a node by signature, not
an administrator by session, so a button for them would be a control no browser
can legitimately use.

## Dispatcher

`application/object-dispatch.ts` — `dispatchObjectSyncQueue(sql, tenantId,
options?)`, an internal worker (not an HTTP endpoint) invoked by
`scripts/object-sync-dispatch.ts` (`bun run sync:objects:dispatch`), one tenant
at a time. Three-phase pattern required by ADR-0006 (never call a provider
inside a transaction):

1. **CLAIM** — one short transaction flips eligible due rows to a transient
   `sending` status (`FOR UPDATE SKIP LOCKED`), reusing `next_retry_at` as a
   claim lease expiry (no new column). Commits immediately.
2. **UPLOAD** — outside any transaction, calls the `ObjectUploader` resolved
   from the row's `requires_upload`
   (`infrastructure/object-storage-uploader.ts`): `createNoopObjectUploader`
   (requires_upload=false — R2 off / `STORAGE_DRIVER=local`, no network/I/O,
   always succeeds) or `createR2ObjectUploader` (requires_upload=true — real
   upload through a SigV4-presigned PUT from Bun's native `Bun.S3Client`, no
   npm SDK; verifies the local file's actual sha256 against the recorded
   checksum before uploading, and BEFORE asking the breaker for a permit).
   Outcomes: `ok`; `ok:false` (an attempt, one retry spent; a provider
   `Retry-After` on 429/503 lengthens, never shortens, the backoff, clamped to
   60 minutes); `ok:false, skipped:true` (the breaker refused, nothing reached
   the provider: no retry spent, row held 30 s, counted as `deferred`, #1432).
   Local faults (missing file, checksum drift, unconfined path) fail the row but
   never touch the shared `object-storage` breaker.
3. **FINALIZE** — a second short transaction per row flips `sending` to `sent`,
   or back to `pending` with backoff (`evaluateObjectRetry`), or to `failed`
   once retries are exhausted.

Naturally idempotent: `sent`/`failed` rows are never re-claimed, and the
destination `objectKey` is itself the dedup key (an S3/R2 PUT to the same key
is an overwrite). A per-provider circuit breaker
(`getProviderCircuitBreaker("object-storage")`) skips claiming
`requires_upload=true` rows while open; `requires_upload=false` rows still run
(they never touch the provider). Every upload is timeout-bounded
(`OBJECT_SYNC_UPLOAD_TIMEOUT_MS`, default 10000). No new OpenAPI/AsyncAPI
contract — the dispatcher is purely internal.

## Retention (decided, not yet enforced; Issue #1695, epic #1397)

Owner decision of 6 December 2026 (comment on #1397), class "Antrean/arsip":
rows are removed **90 days after they are resolved**, and a jsonb or free-text
column whose PII status is `unknown` is **held** until real data has been
sampled. This section records the decision; it enforces nothing, and both
tables stay on the legacy retention ledger (`TABLES_PREDATING_THE_RULE`) with
no `dataLifecycle` descriptor, because a descriptor is a contract the machine
executes and nothing exists for it to point at.

| Table                  | Clock                                               | Held columns                      | Enforcement today                                               |
| ---------------------- | --------------------------------------------------- | --------------------------------- | --------------------------------------------------------------- |
| `awcms_sync_conflicts` | `resolved_at` (set once by the resolve endpoint)    | `payload_json`, `resolution_note` | None: no `DELETE` in `src/` or `scripts/`, no worker grant      |
| `awcms_sync_inbox`     | **Undefined**: no resolved state exists (see below) | `payload_json`                    | None: write-only table, no reader, no `DELETE`, no worker grant |

- An `open` conflict is never aged out; only a `resolved` one counts down.
  The generic executor deletes by age with no status predicate, so it must not
  be pointed at this table.
- `awcms_sync_inbox` rows are inserted as `received` and nothing in this
  repository sets `applied` or `rejected` ("a derived app processes them",
  see below), so "90 days after resolved" has no start for any row. Which clock
  stands in (for example `received_at`) is an owner decision, not made here.
- "Held" means no claim either way: this change does not say the held columns
  are PII-free, and it does not decide a column-level anonymisation. Removing a
  row removes its columns with it.
- The retention path (grant, purge function, descriptor, ledger entry) is
  tracked separately; the ledger entries and the descriptor move together in
  that change.

## Not yet available

- **Server → node replication** — issue #477 / ADR-0077. The second outbox is
  retired and `/sync/pull` now reads `awcms_domain_events`, but
  `SYNC_REPLICABLE_EVENT_TYPES` ships **empty** and two things block the first
  entry, both design work rather than typing:
  1. **payload projection** — a node is HMAC-authenticated, not a session, so
     each replicable event type needs its owning module to declare which fields
     travel. `redactEventPayloadForResponse` cannot be reused: it masks
     `email`/`phone`/`nik`/`npwp`, i.e. exactly what a replica needs;
  2. **commit visibility** — `event_sequence` is assigned at `INSERT` and
     visible at `COMMIT`, so a cursor `event_sequence > checkpoint` can skip an
     event whose transaction committed late. `appendDomainEvent` already solves
     this correctly for consumers by writing a delivery row in the same
     transaction; replication should ride that, not repeat the cursor.
- Automatic application of `awcms_sync_inbox` events to domain tables (this
  foundation has no domain module to apply them — events stay `received`; a
  derived app processes them).
