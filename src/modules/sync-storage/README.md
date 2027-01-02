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
`X-AWCMS-Signature-Version`, and for version 3 `X-AWCMS-Key-ID` and
`X-AWCMS-Nonce`), signed with the deployment-wide secret
(`AWCMS_SYNC_HMAC_SECRET`) or with the node's own key, compared in constant time
against a max skew (`AWCMS_SYNC_MAX_SKEW_SEC`, default 300s, at most 600s).
`X-AWCMS-Tenant-ID` is required for tenant isolation.

### One check for the five routes (ADR-0200 slice 2)

`application/sync-request.ts` is the only check. A key per node is decided in
[ADR-0200](../../../docs/adr/0200-each-sync-node-signs-with-its-own-key-and-the-shared-secret-ends-on-a-date-the-operator-sets.md).
An administrator issues the keys (slice 3, see "Admin surfaces").

- A node signs with the shared secret (v2, or v1 while allowed) or with its own
  key (v2 or v3). Version 3 signs the method, path, key id, timestamp, nonce and
  body bytes, and accepts no query string.
- A version 3 nonce is accepted once (`awcms_sync_node_nonces`, kept 30
  minutes). Version 2 carries no nonce.
- The first accepted request with the own key raises
  `awcms_sync_nodes.auth_scheme` to `node-v2` or `node-v3`. It only goes up.
  After that the shared secret, and version 2 after version 3, answer
  `401 SYNC_NODE_KEY_REQUIRED`.
- The first use of a new key retires the older ones after their overlap.
- A signature that fails counts against its source. The budget of 600 requests a
  minute per node is report-only: it logs and never refuses.
- `last_contact_at` is written at most once an hour.
- A tenant has at most 50 waiting (self-registered, never served, never
  changed) nodes. Saving one with `PATCH /api/v1/sync/nodes/{id}` frees its place.
- `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` is the key ring. A deployment with a ring and
  no shared secret is accepted.
- `awcms_app` cannot select `ciphertext`; it calls
  `awcms_sync_node_keys_live(tenant, node_code)` (`sql/1560`).
- A node that registers itself is activated only once it has its own key (`409
SYNC_NODE_HAS_NO_KEY`), and activating it moves it to `node-v2`, so the
  shared secret stops working for it at once. Nodes from before slice 3 are not
  affected. **Activating a newly registered node needs all of:** the key ring,
  `AUTH_MFA_ENABLED=true`, an enrolled MFA factor for the person who issues the
  key, and the permissions backfill (see "Admin surfaces").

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
- **v1 (legacy)** — `HMAC-SHA256("<timestamp>.<body>")`, used when no
  `X-AWCMS-Signature-Version: 2` header is sent. Neither tenant nor node is
  bound, so it is **refused by default**. `SYNC_HMAC_ALLOW_LEGACY=true` accepts
  it while older nodes move to v2; `security:readiness` fails in production
  while that is set.

**Upgrade order.** Update every node to send v2 (the header and the v2 material)
before upgrading the server. A node that cannot be updated first needs
`SYNC_HMAC_ALLOW_LEGACY=true` on the server until it is.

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
  audited). `nodeCode` changes only for a code that cannot sign version 3.
- `POST /api/v1/sync/nodes` — create a node that is active and signs only with
  its own key (`node_management.create`, `Idempotency-Key`).
- `GET|POST /api/v1/sync/nodes/{id}/keys`,
  `POST .../keys/{keyId}/revoke` — list, issue and revoke keys. Issue
  (`node_keys.create`, MFA enrolment, step-up) shows the key once and takes no
  `Idempotency-Key`; at most two keys live, `overlapDays` 0 to 30 (default 7).
  Revoke (`node_keys.revoke`, `Idempotency-Key`) works at once.
- `POST /api/v1/sync/nodes/{id}/shared-scheme` — set a node that registered
  itself, or is older, back to the shared secret (`node_keys.create`, step-up,
  reason).
- After the upgrade, run `bun run identity-access:permissions:backfill` to give
  the three new permissions to existing owner roles. The screen follows in
  slice 4.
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
The six permissions from before node keys are driven from this one page; the
three of ADR-0200 are API only until its slice 4. Reads go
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

## Retention (enforced; Issue #1695, epic #1397)

Owner decisions of 6 and 10 December 2026, class "Antrean/arsip". Both tables
have a `delegated` `dataLifecycle` descriptor (`sync_storage.sync_inbox`,
`sync_storage.sync_conflicts`) and have left the legacy retention ledger
(`TABLES_PREDATING_THE_RULE`). The purge is
`bun run sync:retention:purge` (`scripts/sync-retention-purge.ts`, functions in
`application/sync-retention-purge.ts`), daily at 03:47.

| Table                  | Rows are deleted                                                                               | Held columns                      |
| ---------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------- |
| `awcms_sync_inbox`     | 90 days after `received_at`, whatever the status (processed or not)                            | `payload_json`                    |
| `awcms_sync_conflicts` | 90 days after `resolved_at`, and only when `status = 'resolved'`; an open one is never deleted | `payload_json`, `resolution_note` |

`awcms_sync_push_batches` (counts per batch, no payload) is deleted 90 days after
`created_at` by the generic `data-lifecycle:archive-purge` job
(`sync_storage.sync_push_batches`, Issue #1397). To keep what a node sent, a legal
hold has to name it together with `sync_storage.sync_inbox` and
`sync_storage.sync_conflicts`; a hold on those two does not keep the push batches.
The database refuses the worker's delete of a batch younger than 90 days.

- **Delegated, not generic.** A purge by age alone would delete OPEN
  conflicts. The purge function names `status = 'resolved'`.
- **"Held" columns.** `payload_json` and `resolution_note` have an unknown PII
  status. The row policy above still applies to them; "held" only means that
  no PII-free claim is made and that no per-column anonymisation exists. The row
  is deleted whole.
- **Two layers.** The 90 days are written in the purge's own predicate and again
  as a RESTRICTIVE `FOR DELETE TO awcms_worker` policy per table (`sql/990`), so
  a wrong predicate removes less, never more. `awcms_worker` holds `SELECT` on
  four columns per table (never `payload_json` or `resolution_note`) and
  `DELETE`; it holds no `INSERT` or `UPDATE`, which is what the floors rest on.
  `awcms_app` holds no `DELETE` on either table (`sql/991`).
  `security:readiness` pins the grants and the two policies.
- **The runtime role cannot back-date the clocks** (security audit M-1 of
  PR #1951). Revoking `DELETE` from `awcms_app` alone did not close that: it
  still held `UPDATE`, so it could set `received_at` or `resolved_at` into the
  past, or mark an open conflict `resolved` with an old stamp, and the next
  worker pass would delete the row. Two further controls close it.
  `sql/997` revokes `UPDATE` on `awcms_sync_inbox` (nothing in `src/` or
  `scripts/` updates it; push only inserts). `awcms_app` keeps `UPDATE` on
  `awcms_sync_conflicts` because the resolve endpoint needs it, so `sql/998`
  adds a `BEFORE UPDATE` guard for the runtime role and its members
  (superusers and the owner are outside it): a row whose stored status is
  already `resolved` is not updated again, and a row becomes `resolved` only
  with `resolved_at = now()`. The resolve endpoint therefore writes the database
  clock, not the application's. `INSERT` is not guarded: a row the caller
  creates itself is its own. `security:readiness` pins the body of the guard,
  the trigger set of the table and the app privilege matrix.
- **Role requirement.** The job REQUIRES `WORKER_DATABASE_URL` and the
  `awcms_worker` role (`sql/990`) and refuses to start otherwise, with a
  message that names roles only. `getWorkerDatabaseClient()` falls back to
  `DATABASE_URL` (`awcms_app`) when `WORKER_DATABASE_URL` is unset, and after
  `sql/991` that role has no `DELETE`, so every pass would fail
  `permission denied`; if the fallback URL were the table owner or a superuser,
  the RESTRICTIVE floor would not apply at all. The start-up check is the
  `assertConnectedAsDedicatedRole` of the other dedicated-role jobs: session
  and current user are `awcms_worker`, neither superuser nor `BYPASSRLS`, a
  member of no other role.
- **`resolution_note` also lives in the audit trail** (audit M-2). The resolve
  endpoint copies the note into the audit event attributes
  (`{ resolution, note }`) in the same transaction, and `note` is not a
  redaction key, so that copy of operator-written text outlives the conflict row
  for the whole audit retention. Deleting the conflict does not delete it. The
  endpoint is unchanged in this change; the copy is recorded here, in the
  descriptor rationale and in the PII ledger inventory.
- **Every tenant.** The job visits every tenant whatever its `status`
  (`active`, `inactive`, `suspended`): the owner's class policy has no
  tenant-status exception, so an inactive or suspended tenant's expired rows
  are purged too. A legal hold on the tenant or on a `sync_storage` descriptor
  skips that table for that tenant, asked through the shared guard
  (`LegalHoldGuardPort`, `isDescriptorHeld`), exactly as the other sweeps do.
  The window between that check and the DELETE is the shared guard's known
  limitation (Issue #1938), not closed here.
- **Failure isolation.** A tenant whose pass throws does not stop the tenants
  after it, and the inbox pass does not stop the conflicts pass; the run ends
  `partial` with a non-zero exit code. A tenant that hits the pass cap with rows
  still due is named and also makes the run `partial`.
- **First run.** Both clocks are facts already in the past, so the first run
  deletes the whole expired backlog at once and irreversibly. The job is
  registered `review-before-first-run`, its crontab line is generated commented
  out, and `--dry-run` counts per tenant with the same predicates and the same
  legal-hold question.
- **Ages use the database clock** (`now()` in the statement), the clock the
  floors compare with.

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
