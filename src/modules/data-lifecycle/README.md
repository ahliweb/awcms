🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Data Lifecycle

Ported from awcms-micro Issue #745 (ADR-0037). `type: "system"` — a System
Foundation module the same layer as `logging`/`sync_storage`/
`visitor_analytics`: platform governance infrastructure every tenant shares the
mechanism of, not a tenant-facing business feature.

## Why this module exists

This base already has several resource-specific retention/purge jobs
(`logs:audit:purge`, `analytics:purge`, ...), each hand-rolling its own
retention semantics, batching, and audit trail. As more high-volume tables
accumulate, that pattern doesn't scale — every module re-derives the same
governance questions (how long to keep data, whether to archive before deleting,
how legal holds interact with purge, how to batch safely) slightly differently.

This module adds a **module-contributed registry** (a static, code-only contract
each owning module declares about its own high-volume tables) plus a **safe
lifecycle engine** (dry-run planning, bounded archive/purge, legal holds) that
operates on that contract — never on another module's schema directly.

## What this module does NOT do

- **Own another module's table.** Per ADR-0013 §6 ("no shared-table write"),
  `data_lifecycle` never writes to `awcms_audit_events`, `awcms_visit_events`, or
  any other module's table directly. It owns exactly four tables of its own
  (below).
- **Duplicate an existing purge mechanism.** A table with an `executionMode:
"delegated"` descriptor (e.g. `logging.audit_events`) keeps its existing job
  (`bun run logs:audit:purge`) as the sole mutator — this module only reads it
  for dry-run backlog visibility. But the delegated adopter's OWN purge function
  is the real legal-hold enforcement point (see Legal holds below).
- **Assert one universal legal retention period.** Every descriptor declares its
  own `retentionClass`/bounds.
- **Automate partitioning.** `partition.eligible` is guidance/runbook metadata
  only — no descriptor triggers an actual `CREATE TABLE ... PARTITION OF`
  migration.

## The descriptor contract (`HighVolumeTableDescriptor`)

Defined in `src/modules/_shared/module-contract.ts` (alongside
`ModulePermissionDescriptor`/`ProjectionDescriptor`/etc. — same "module declares
its own array, a central aggregator reads `listModules()`" shape). A module
contributes one entry per high-volume table in its own `module.ts`'s
`dataLifecycle` array:

```ts
dataLifecycle: [
  {
    key: "logging.audit_events", // "<ownerModuleKey>.<tableShortName>", unique
    tableName: "awcms_audit_events",
    ownerModuleKey: "logging", // must equal this module's own key
    scope: "tenant", // "tenant" | "global"
    cursorColumn: "created_at", // batching/ordering column
    retentionClass: "audit_security",
    retentionMinDays: 365,
    retentionMaxDays: 1825,
    defaultRetentionDays: 730,
    partition: { eligible: true, granularity: "monthly", rationale: "..." },
    archive: { archivable: false, rationale: "..." },
    deletion: { mode: "hard_delete", rationale: "..." },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [{ columns: ["tenant_id", "created_at"], purpose: "..." }],
    batchLimit: 5000,
    backupRestoreNotes: "...",
    executionMode: "delegated",
    existingAdopter: {
      jobCommand: "bun run logs:audit:purge",
      purgeFunctionRef:
        "src/modules/logging/application/audit-purge.ts#purgeExpiredAuditEvents",
      description: "..."
    }
  }
];
```

This is **trusted code-only metadata** — never tenant/request-controlled, never
itself duplicated into a mutable settings table.

### `executionMode`: `"delegated"`, `"generic"` and `"definer"`

- **`"delegated"`** — the owning module already has its own hand-rolled purge
  function/job. `data_lifecycle`'s engine may READ the table for a dry-run count
  (safe, read-only) but never mutates it. Requires `existingAdopter`.
- **`"generic"`** — no existing mechanism; the owning module opts the table into
  `data_lifecycle`'s own bounded archive/purge execution, using ONLY the metadata
  declared right here (table/tenant/cursor column names, batch limit, and which
  rows may go). Must NOT also declare `existingAdopter`.

- **`"definer"`** — like `"generic"`, but for a table the job role gets no right
  on (Issue #1397). The descriptor names its `SECURITY DEFINER` functions in
  `definerPurge`: one counts the due rows, one deletes a batch of them, and two
  optional ones count the rows the purge keeps (`heldCountFunction`) and the rows
  of a linked table that go with them (`linkedCountFunction`), both for the dry
  run. The functions decide which rows may go and hold the age floor, so the descriptor
  declares no `purgeableRows`, no `restrictionHolds`, no `existingAdopter` and no
  archive. Only this mode may be `scope: "global"` with an effect: the engine runs
  it once per job run, it cannot declare an applicable legal hold, and a hold that
  names it is refused. A tenant purge function asks for an active hold itself too. The gate
  `data-lifecycle:worker-grants:check` asks the migrations for the functions, and
  `security:readiness` pins them and their owner roles
  (`scripts/lib/definer-purge-readiness.ts`).

### `purgeableRows`: which old rows may go (Issue #2434)

The engine finds rows by age. Age does not say whether a row is still in force: a
confirmed newsletter subscriber and an active server are old and still count.
Every `"generic"` descriptor therefore states which rows may go, always **on top
of** the age:

| `rows`   | Meaning                                                | Needs                                                           |
| -------- | ------------------------------------------------------ | --------------------------------------------------------------- |
| `"all"`  | Every old row may go.                                  | `stateColumns`: every column that looks like a state or an end. |
| `"none"` | Age never removes a row. The worker needs no `DELETE`. |                                                                 |
| `"only"` | A row goes when it meets all conditions of one group.  | `anyOf`: groups of conditions.                                  |

A condition is typed, never SQL: a column with a list of values, a time that lies
before the cutoff (`before: "cutoff"`), a time that lies more than a fixed number
of days back (`olderThanDays`), an empty column, or a row that does or does
not exist in another table of the same tenant (`rowIn`, `noRowIn`), or a row of another
table that names the person of this row (`personVia`): that row waits while the person has
a request to restrict processing or a restriction (Issue #2403).

- **Count from the end.** Where a row has an end (`expires_at`, `decided_at`, the
  `updated_at` of a finished job), the retention period counts from there. No
  period gets shorter by it.
- **One place.** `domain/purgeable-rows.ts` turns the statement into the `WHERE`
  clause. The purge, the archive and the dry-run count all use it. The `DELETE`
  carries the clause a second time on the row itself, so a row that changes while
  the purge waits for its lock is asked again.
- **Archivable tables** archive only up to the oldest row that may not go yet.
  Otherwise that row could later be purged without an archive.
- **Fail closed.** Without a statement the gate refuses the descriptor and the
  engine deletes nothing from the table (`MissingPurgeableRowsError`).
- **A second lock in the database** (`sql/1210`, `sql/1230`): RESTRICTIVE delete policies for
  `awcms_worker` on newsletter subscribers, support access grants, OMES servers,
  OMES worker enrollments and OMES jobs. They hold even when a job of an older release runs.

Among the tables registered as `"delegated"`
adopters (many more since) are `logging.audit_events`,
`visitor_analytics.visit_events` and, since Issue #1686,
`visitor_analytics.visitor_sessions` — the pilot of the PII retention review
(epic #1397): a delegated descriptor whose job anonymises at 90 days and deletes at
13 months, replacing the table's entry in the legacy ledger.

## Registry validation gate

`domain/lifecycle-registry.ts`'s `validateLifecycleRegistry` — pure code, no I/O
— checks every contributed descriptor: unique `key`/`tableName`, `ownerModuleKey`
matches the declaring module, valid `scope`/`retentionClass`, `retentionMinDays
<= defaultRetentionDays <= retentionMaxDays`, partition/archive/deletion/legalHold
policies present and internally consistent (in particular: `legalHold.applicable:
true` MUST pair with `precedence: "overrides_retention"` — this cannot be
declared away), at least one required index (a tenant+cursor composite
specifically for `"generic"` descriptors), a sane `batchLimit`, and
`executionMode`/`existingAdopter`/`purgeableRows` consistency. The script around it
also reads `sql/`: the columns that `purgeableRows` names must exist, and
`rows: "all"` must name every state-like column (`status`, `revoked_at`,
`expires_at`…), so a state column added later fails the gate.

Wired into `bun run check` via `bun run data-lifecycle:registry:check`
(`scripts/data-lifecycle-registry-check.ts`). Also re-checked by
`security:readiness`'s `checkDataLifecycleRegistryValid` (defense in depth:
visible from the go-live checklist too, not only CI).

## Legal holds

`domain/legal-hold.ts` (pure rules) + `application/legal-hold-service.ts`
(persistence + audit). A legal hold record — scope (a specific descriptor key, or
`null` for tenant-wide), reason, authority reference, start/end, approval, audit —
**overrides ordinary retention/purge** whenever it applies, checked BEFORE
anything else that could report a row purgeable.

**Cannot be silently bypassed**: `legalHold.applicable` on a descriptor is
documentation/guidance only, deliberately NOT consulted by the enforcement path
(`evaluateLegalHoldForDescriptor`) — an actual hold record targeting a
descriptor's `key` (or tenant-wide) always applies, regardless of what that
descriptor's own metadata claims. Nor can a `retentionDaysOverride` widen
eligibility around a hold — the hold check runs first and unconditionally.

**Enforcement across module boundaries** (`_shared/ports/legal-hold-guard-port.ts`):
a `"delegated"` adopter's OWN purge function is the real enforcement point for
its own table, because `data_lifecycle`'s engine never mutates a delegated table.
Each such purge function takes a `LegalHoldGuardPort` and skips its
descriptor-covered DELETE when that descriptor is held. The concrete adapter
(`application/legal-hold-guard-port-adapter.ts`) is wired at the composition roots
(`scripts/audit-log-purge.ts`, `scripts/visitor-analytics-purge.ts`,
`src/pages/api/v1/analytics/retention/purge.ts`) — never imported directly from
inside `logging`/`visitor_analytics`' `application`/`domain` trees, which would
create a forbidden circular import (ADR-0011).

**Hold creation and retention sweeps are serialized per tenant** (Issue #1938): a sweep checks the guard and then deletes or anonymizes, and under READ COMMITTED a hold committed in between used to be missed for that batch. Every sweep now takes the tenant's SHARED advisory lock (`src/lib/database/tenant-retention-lock.ts`) for the transaction that checks the hold AND runs the mutating statement (the guard adapter takes it for you, so consulting the guard without it is impossible; the SQL-function sweeps take it in their TypeScript wrapper), and `createLegalHold` takes the EXCLUSIVE form before its `INSERT`, so it waits for in-flight batches and every later batch sees the hold. Releasing a hold takes no lock. A sweep MUST run its `DELETE`/`UPDATE` in the same transaction as its guard call and keep the batch short; the wait is bounded by the batch and the statement timeout. See `docs/awcms/data-lifecycle.md` §Legal hold.

**The manual purge endpoints consult the guard too** (Issue #2107): `POST /api/v1/blog/{posts,pages,institutions}/{id}/purge` and `POST /api/v1/media/objects/{id}/purge` call it through `src/lib/retention/manual-purge-legal-hold.ts` in the same transaction as the delete and answer `409 LEGAL_HOLD_ACTIVE` while a hold applies. Posts and pages have registered `delegated` descriptors (`blog_content.blog_posts`, `blog_content.blog_pages`, Issue #2127), so a hold can be scoped to them or cover the tenant; the descriptors add no sweep.

**Default-deny release**: `legal_hold.create` and `legal_hold.release` are
separate permissions — a role holding `create` does not implicitly hold
`release`. The `data_lifecycle.legal_hold_maker_checker` SoD rule (`module.ts`)
enforces this as a genuine maker/checker conflict. Both are reason-required,
permission-gated, `Idempotency-Key`-required, and audited `critical`. `release`
is a high-risk `AccessAction` (`identity-access/domain/access-control.ts`).

**The register cannot be edited or erased by the runtime role** (Issue #1918, `sql/710`, a gate for ADR-0185 S5): every purge and anonymisation path consults `awcms_data_lifecycle_legal_holds`, so a floor that rested on a row `awcms_app` could write would be no floor. `awcms_app` holds `SELECT`, `INSERT` and `UPDATE` and no `DELETE`, and three row triggers make the table a state machine that binds every role, the owner and a superuser included: `BEFORE DELETE` refuses outright (a hold is released, never erased); `BEFORE INSERT` requires a hold to be born `active` with no release stamp and stamps `created_at`/`updated_at` from the database clock; `BEFORE UPDATE` lets an `active` hold move only to `released`, changing only `status`, `released_by`, `released_at`, `release_reason` and `updated_at` (so `descriptor_key`, `starts_at`, `ends_at` and the rest of the scope cannot be moved), and stamps `released_at` from the database clock (`clock_timestamp()`; the value the writer sent is ignored, so a release can be neither back-dated nor future-dated); a `released` hold is final (no revival, no rewritten stamp). **Extending a hold means creating the new hold FIRST and only then releasing the old one**: there is no edit of `ends_at`, and releasing first would leave a window in which the data is not frozen. `security:readiness` pins the three trigger bodies exactly, the exact trigger set of the table and the `awcms_app` grant matrix, and probes the behaviour in a rolled-back transaction as `awcms_app` (`checkLegalHoldIntegrity`). Not covered: the triggers do not fire under the operator path `session_replication_role = replica`, and `TRUNCATE` is not a row event (a superuser or the table owner can still `TRUNCATE`).

A hold is per tenant, so it cannot reach a `scope: "global"` table: a new hold
that names a global descriptor with `legalHold.applicable: false` is refused
(`collectHoldableLifecycleDescriptorKeys`, Issue #1397).

## Retention of the legal-hold register (Issue #1696, epic #1397)

Owner decision of 6 December 2026, class "Bukti tata kelola" (governance evidence): `awcms_data_lifecycle_legal_holds` is retained as audit evidence with **no age-based purge**. It carries a reasoned refusal in `module.ts` (`exemptions.boundedByDesign`) and has left the legacy retention ledger (83 to 82). A row is one human-authored hold (`createLegalHold`, permission `legal_hold.create`), ended only by `releaseLegalHold`, which flips the status and stamps the release while the row stays; no code deletes one. Growth follows administrator actions and has no time ceiling, by decision. A hold is the record that a retention rule was suspended and on whose authority, so deleting it by age could erase that evidence, and a generic age descriptor would also delete a still-active hold. The three actor stamps stay under the obligation the hold represents (`subjectData`, ADR-0037).

**Open, recorded and not decided here:** `scope_description` and `reason` are free text and may name the data subject; their PII status is `unknown` and is held until sampling (the owner's decision for every unknown column). `tests/legal-holds-retention.test.ts` fails when a `DELETE` of the table appears in `src/`. No schema, API, event or runtime change; nothing is purged.

## Dry-run lifecycle planning

`application/dry-run-planner.ts`'s `planLifecycleDryRun` — generic across any
`scope: "tenant"` descriptor, entirely `SELECT count(*)` statements, zero
mutation. Reports `eligibleCount`/`heldCount`/`archivedCount`/`purgeableCount`/
`blockedCount`. On-demand via `POST /api/v1/data-lifecycle/dry-run` (zero
persistence, no `Idempotency-Key` needed — genuinely zero side effect) or as part
of the scheduled job (which DOES persist a run-history row per descriptor per
tenant per invocation).

## Bounded archive/purge engine

`application/archive-purge-job.ts`'s `runDataLifecycleArchivePurge`, wrapped by
`scripts/data-lifecycle-archive-purge.ts` (`bun run data-lifecycle:archive-purge`)
using the shared worker runner (`src/lib/jobs/*`) — advisory lock, timeout,
SIGTERM/SIGINT-aware cancellation, JSON telemetry.

- Tenant-first iteration; legal holds re-fetched fresh per batch pass (a hold
  created mid-backlog takes effect on the very next pass).
- `"generic"` descriptors: bounded archive pass (SELECT batch -> write via the
  archive port OUTSIDE any DB transaction -> record manifest + advance cursor in
  a new transaction), then a bounded purge pass over the rows that may go
  (`purgeableRows`, above; single-transaction bounded
  `DELETE ... RETURNING`, purging only rows already covered by an archive manifest
  when `archive.archivable`). Only `deletion.mode === "hard_delete"` is executed.
- **A mark per row** (`archive.archivedColumn`, Issue #2463): such a table is not resumed by a
  point in time. The archive pass takes the rows that may go and have no mark and marks them by
  primary key with the manifest; the purge deletes marked rows only. A row that may not go yet
  is skipped by itself, holds nothing back, and is archived once it may go. Without the mark,
  the archive stops at the oldest such row, so the registry gate requires the column for an
  archivable table that asks about a person. The job role needs `UPDATE` on the column.
- `"delegated"` descriptors: a dry-run snapshot only, recorded to
  `awcms_data_lifecycle_runs` — never mutated.

### Timestamp precision (read before touching cursor comparisons)

Every cursor-boundary comparison is padded by `CURSOR_BOUNDARY_SAFETY_MARGIN_MS`
(1ms, `domain/cursor-boundary.ts`). This is NOT decorative — `timestamptz` has
microsecond resolution but a value read back through Bun.SQL as a JS `Date` only
has millisecond resolution, silently truncating the true value DOWN. An earlier
version of this code compared un-padded truncated values directly, which
permanently excluded the boundary row (one row short every archive cycle) and
looped the archive resume on the same last row. If you touch the boundary logic,
re-run `tests/data-lifecycle-cursor-boundary.test.ts` and the DB-gated
integration test.

### Cursor column type: `timestamptz` (default) and `date` (purge-only)

A descriptor may declare `cursorColumnType: "date"` for a daily aggregate (a
reporting projection's `day`). Bound as `($N::timestamptz AT TIME ZONE 'UTC')::date`
(`cursorBoundSql`, `domain/cursor-boundary.ts`), so the retention boundary is the
UTC calendar date of the cutoff and does not move with the database session
TimeZone; a day is kept until it is strictly older than the cutoff day (Issue
#1276 audit). A `date` cursor is **purge-only**: the registry gate refuses
`archive.archivable: true` with it, and the engine throws if one reaches it,
because every row of a day shares one cursor value, and the archive resume
cursor cannot step through more rows than one `batchLimit` of a shared value
(the purge upper bound would then cover rows that were never archived). Lifting
that needs a composite `(cursor, id)` cursor. The same tie risk exists, much
rarer, for a `timestamptz` cursor (see the header of
`application/archive-purge-job.ts`).

## Provider-neutral archive port

`domain/archive-port.ts` (interface) +
`infrastructure/local-archive-adapter.ts` (the DEFAULT, only-implemented adapter):
filesystem JSONL/CSV artifacts under `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (doc 18),
SHA-256 checksummed, one manifest row per artifact
(`awcms_data_lifecycle_archive_manifests`). `external_object_storage` is a valid
`archive.port` value a descriptor can declare (forward-compatible typing) but has
no concrete adapter yet. The local adapter writes directories 0700 and files 0600.
For a descriptor with `archive.requiresConfiguredStore` it writes only into a root
that holds the operator's `.awcms-archive-store` file, and never creates that root
(Issue #1397).

CSV archives are formula-neutral (Issue #978, PS-18) through the shared
`src/lib/security/csv-formula.ts`, in its **reversible** mode: a cell beginning
with `=`, `+`, `-`, `@`, TAB or CR is written with a leading single quote, a cell
that already begins with `'` plus one of those is prefixed too, and
`ArchivePort.read()` strips exactly one quote, so the restore procedure below gets
the original bytes back. This module is deliberately NOT bound by the payroll data
boundary (`src/modules/_shared/payroll-data-boundary.ts`): retention and legal
hold must name every payroll table (PS-17).

### Restore procedure (local/offline archive)

`ArchivePort.read()` reads an artifact back for reconciliation/testing; it
deliberately never writes back into the source table itself. A real restore into
a live table is a manual, documented operator procedure: (1) locate the artifact
via its `awcms_data_lifecycle_archive_manifests` row (`artifact_location`,
`checksum_hex`); (2) verify its checksum with `ArchivePort.verify(location,
expectedHex)`; (3) read rows with `ArchivePort.read(location)` — values come back
as JSON/CSV-native types (a `timestamptz` column round-trips as an ISO string,
not a `Date`), so re-cast per column before INSERT; (4) INSERT into the OWNING
module's table via that module's own code (never a cross-module write), inside a
`withTenant` transaction for the artifact's tenant. This same "no shared-table
write" boundary (ADR-0013 §6) applies during a restore.

## Schema (migration `055_awcms_data_lifecycle_schema.sql`)

Four tenant-scoped tables (`ENABLE`+`FORCE ROW LEVEL SECURITY`, `tenant_isolation`
policy) in this migration:

- **`awcms_data_lifecycle_legal_holds`** — the one genuine runtime/tenant
  override this system needs.
- **`awcms_data_lifecycle_cursors`** — bounded-job pause/resume state per
  (tenant, descriptor, phase).
- **`awcms_data_lifecycle_archive_manifests`** — archive artifact evidence.
- **`awcms_data_lifecycle_runs`** — dry-run/archive/purge execution history,
  categorized AGGREGATE counts only. Also a registered `"generic"` descriptor of
  its own.

`awcms_worker` (sql/022) grants are narrow and explicit: `SELECT` ONLY on legal
holds (the worker reads holds, never creates/releases them — that stays an
admin/API action), `SELECT,INSERT,UPDATE` on cursors/manifests, `SELECT,INSERT,
DELETE` on runs. `awcms_app` needs no explicit grant — all four tables are
RLS-FORCE'd tenant-scoped, already covered by sql/019's blanket `ALTER DEFAULT
PRIVILEGES`.

## Permission seed (migration `056_awcms_data_lifecycle_permissions.sql`)

Verbatim match to `domain/data-lifecycle-permissions.ts`'s
`DATA_LIFECYCLE_PERMISSIONS`:

| Permission key                      | Action    | Notes                                                 |
| ----------------------------------- | --------- | ----------------------------------------------------- |
| `data_lifecycle.registry.read`      | `read`    | Code-declared metadata only                           |
| `data_lifecycle.legal_hold.read`    | `read`    |                                                       |
| `data_lifecycle.legal_hold.create`  | `create`  | Does not imply release                                |
| `data_lifecycle.legal_hold.release` | `release` | New `AccessAction`; default-deny separate from create |
| `data_lifecycle.plan.analyze`       | `analyze` | On-demand dry-run trigger                             |
| `data_lifecycle.runs.read`          | `read`    | Aggregated counts only                                |

## API (`src/pages/api/v1/data-lifecycle/*`)

- `GET /api/v1/data-lifecycle/registry` — list descriptors (metadata only).
- `POST /api/v1/data-lifecycle/dry-run` — on-demand plan for one descriptor.
- `GET /api/v1/data-lifecycle/runs` — run history.
- `GET`/`POST /api/v1/data-lifecycle/legal-holds` — list/create.
- `POST /api/v1/data-lifecycle/legal-holds/{id}/release` — release.
- `GET`/`POST /api/v1/data-lifecycle/processing-restrictions`, and `POST …/{id}/decide`,
  `…/informed` and `…/lift` — requests to restrict processing (below).

Real archive/purge execution is deliberately **not** exposed over HTTP — an
unattended maintenance operation, not a user action.

## Requests to restrict processing (Issue #2403, ADR-0203)

One row per request in `awcms_processing_restrictions` (`sql/1233`), at most one open row
per person. The steps for an operator are in
[`docs/awcms/data-lifecycle.md`](../../../docs/awcms/data-lifecycle.md#requests-to-restrict-processing-issue-2403).

- **The database keeps the steps.** A trigger refuses every change that is not the next
  step, `awcms_app` has no `DELETE`, and a profile with an open row cannot be merged away.
  `security:readiness` pins the trigger and the grants.
- **How a module asks:** `_shared/ports/processing-restriction-port.ts`. The one who asks
  holds a shared lock on the person until its transaction ends; applying takes the
  exclusive one, after the retention lock of the tenant (recording a request takes that one
  too, so a purge under way ends first). When the wait is too long the
  answer is `503 RESTRICTION_BUSY` and nothing changed.
- **The automatic erasure asks in the database** (`sql/1250`, #2463), not through the port:
  the due rules of accounts and profiles, the list of who is told, the guard that completes a
  proposal, and two floors on `awcms_profile_anonymizer` leave out a person with a
  `requested` or `applied` row. A pass takes the shared retention lock before it reads.
- **The queue purges of Telegram, push and WhatsApp ask in their own `DELETE`** (#2463,
  step 2), before the `LIMIT`. They hold the shared retention lock, and `awcms_worker` reads
  only `tenant_id`, `profile_id` and `status` of a request. No migration was needed.
- **The email queue purge matches by address** (#2463): a message and its attempts stay when
  `to_address` equals a login or email identifier of a restricted person. `sql/1280` lets
  `awcms_worker` read the email rows of the profile identifiers, and no other type.
- **The visit purge and the comment sweep ask by the account on the row** (#2463, step 3):
  `identity_id` of a visit event or session, `author_user_id` of a comment. No migration was
  needed.
- **Form drafts, invitations and registration requests ask by the account on the row**
  (#2463, step 4): `created_by` of a draft, `accepted_tenant_user_id` of an invitation,
  `created_identity_id` of a registration request. The last two are `personVia` conditions
  of the generic engine, where a completed erasure of the account lets the row go.
  `sql/1290` lets `awcms_worker` read the accepting account of an invitation. An invitation
  or request without an account is matched by its address (`personByAddress`, `sql/1300`),
  like the email queue.
- **The remaining ties (#2463, step 5):** newsletter subscribers by address, erasure notices by `profile_id` or `tenant_user_id` (this
  module), commission intake requests by employment, leads and follow-up tasks by the link to
  a profile (`sql/1310`, `sql/1311`, `sql/1321`).
- **Data-subject request records ask by the account they are about** (`subject_tenant_user_id`,
  `sql/1320`). Because the table is archived before it is purged, it uses a mark per row, below.
  Rows that are not tied to a person without a new identity rule are out of scope (ADR-0203
  section 7 point 9); a legal hold keeps them. So are delegated access grants, workflow
  instances and history, as records of authority and of who acted (point 10).
- **The three archived histories ask by every account a row names,** the one who acted
  included (`restrictionHolds`, ADR-0203 section 7 point 12, Issue #1397): business scope
  assignment events, tenant status transitions and event replays. Neither the copy nor the
  delete happens, and the dry run counts the rows as held. A platform operator is asked about
  under the platform tenant's context (`application/restriction-hold-accounts.ts`).
- **A module that starts to ask** changes its line in `_shared/processing-coverage.ts` in the
  same pull request. `tests/processing-coverage.test.ts` fails otherwise.
- **Permissions** (`sql/1234`): `data_lifecycle.processing_restriction.read`, `.create`,
  `.approve`, `.release`. They are in the catalog and given to no role.
- **One's own request** may be applied, but refused, closed or lifted only when no other
  active account of the tenant could do it.
- **Screen:** `src/components/admin/ProcessingRestrictions.astro` on `/admin/subject-requests`.
  The marks read through `application/processing-restriction-marks.ts`, which returns no free
  text and takes no lock, so it is for showing and never for deciding whether to process.
- **Reading the list is a sensitive read** (`_shared/sensitive-reads.ts`), on the screen and
  in the `GET` route.

## 90-day account anonymisation proposals (Issue #1834, ADR-0184 Accepted)

The "Identitas & akun" class of epic #1397 (owner decision of 6 December 2026) is anonymised 90 days after an account is deactivated, through ADR-0094. This module owns the ledger that carries it and the job that feeds it.

- **`bun run data-lifecycle:retention-anonymization:propose`** (daily, `awcms_worker`) calls `awcms_propose_retention_anonymizations` (`sql/881`, a narrow SECURITY DEFINER function) which opens one `pending_approval` erasure request per account that is due, oldest first, bounded per pass. **It erases nothing.** The request has `origin = 'retention_sweep'`, `scope = 'account_class'` and no maker (`requested_by` is NULL, allowed by a CHECK for this origin only), and at most one is pending per account (partial unique index).
- **A human decides it** through `POST /api/v1/data-lifecycle/subject-requests/{id}/decide` (`data_lifecycle.subject_erasure.approve`). Before the claim writes anything, the endpoint asks `awcms_retention_anonymization_eligible` again for that account (after a NO KEY UPDATE lock on the membership row) and refuses a proposal that is no longer due with `409 SUBJECT_NOT_DUE`: the account was reactivated, became the last administrator, is under a legal hold that reaches the class, or was already erased. When a legal hold is the cause, the request is left pending and approved after the hold is released, because the sweep does not propose the account again in the same deactivation episode; otherwise it is rejected. An approved `account_class` request hands the executor only the `identity_access` and `profile_identity` descriptors; a person's own `full` request is unchanged.
- **The holder is told (Issue #2405).** `bun run data-lifecycle:account-erasure-notices:queue` (daily, `awcms_worker`) sends an e-mail from 7 days before the 90 days end. The approval is possible 72 hours after that e-mail was queued, else `409 ERASURE_NOTICE_PENDING` with `details.approvableFrom`; the approval queues a second e-mail in its transaction and cancels the first one if it still waits. `sql/1192` decides who is told and writes the mail, and a trigger (`sql/1193`) refuses to complete a proposal without the notice. A request of the person herself needs none. Rules: [`docs/awcms/data-lifecycle.md`](../../../docs/awcms/data-lifecycle.md#the-e-mails-about-an-inactive-account).
- **`--dry-run`** lists how many accounts a real run would propose for, per tenant, and opens nothing.
- **Owner decisions of 2026-12-07** (ADR-0184): the checker is not waived, and approval of a proposal is ONE human (no maker, so maker-is-not-checker is not involved; a CHECK keeps a sweep request pending until a decision names a checker other than the person it is about); profiles and identifiers with no account are a separate sub-issue; accounts inactive before the release start at the migration time; legal holds are per descriptor and fail closed.
- **The checker is shown what approving writes** (the tables and whether each is anonymised, deleted or revoked) on `/admin/subject-requests`, and the approval's audit row records `origin`, `scope` and the tables written with their row counts.
- **An export returns whole rows only where the row IS the person's.** A row that names the person ONLY through an `actor` column (the invitation they sent, the registration request they reviewed, the supplier profile they created) is somebody else's: it comes back as METADATA in `actorStampedRows` (the row id, the matched stamp, its timestamps and the descriptor's allow-listed `actorRowColumns`), never in `rows`, so a staff member's export no longer carries the name or address of a colleague, an applicant or a supplier (Issue #1845, contract 4.23.0). A row matching through a `subject` column is exported whole, as before, and appears once. An unclassified column is read as `actor` (fail-closed) and `subject-data:registry:check` requires every column of an exportable descriptor to be classified. Both lists share the one row cap, and a replay of a payroll table re-reads both classes by id.
- **An erasure writes only rows that ARE the person's.** Every column of a descriptor that writes is classified `kind: "subject"` or `"actor"` (contract 4.22.0, ADR-0184 Decision 6); the executor writes through subject columns only, for the sweep and for a person's own `full` request alike, and `subject-data:registry:check` fails on an unclassified column. Before this, erasing the person who last edited a supplier overwrote the supplier's name.
- **The erasure report names what it left live (Issue #1845, F-4, owner decision of 2026-12-09).** The approval response of `.../decide` carries `credentialsCreatedBySubject` (id, name, status, created and expiry instants; never a secret, a permission key, an IP range or the service account's id) and `credentialsCreatedBySubjectTruncated`: the machine credentials the erased person CREATED for another service account that are still live, oldest first, at most 100. They are NOT revoked (they belong to that account), so an administrator revokes them by hand; the name and instants go only to a caller who ALSO holds `identity_access.machine_credentials.read` (otherwise items are `{id}` plus `credentialsCreatedBySubjectCount`), and the stored replay body keeps ids only; their ids are in the audit row (`stillLiveCreatedIds`). The credentials issued TO the person are revoked by the erasure, with the approver as revoker, REQUIRED by `runSubjectErasure` (a `revoked_by_tenant_user_id` was missing, so the erasure of anyone holding a live machine credential aborted with 23514 until #1845). The same credentials appear in the subject export as actor-stamped metadata, name included by one exact gate exception (ADR-0094 amendment).
- **A legal hold wins over a subject erasure.** A hold that keeps a table the erasure would write for this person makes `.../decide` answer `409 ERASURE_BLOCKED` (with the held descriptor keys for a caller who may read holds); nothing is erased and the request stays pending. See `docs/awcms/data-lifecycle.md` for which hold keeps which table.
- **A module can add its own erasure, and a hold on it stops the approval (Issue #2341, ADR-0108 addendum).** `SubjectDataDescriptor.eraser` runs before the generic writes and only in its own module; `whatsapp_delivery` has one, and `hr_workforce` has one that is the whole deletion of the location verdicts (Issue #2402: a table reached through a parent row, ADR-0142 amendment). When it reports a legal hold on data the person has, `.../decide` answers `409 ERASURE_BLOCKED`, nothing is erased and the request stays pending. What it could not reach is listed with the skipped columns in the audit row.
- **Recorded residual (F-5, Issue #1845): mail the person RECEIVED.** Queued messages are keyed by an address hash, not by the account, so the erasure does not reach them and the export does not return them; they leave with the email queue's retention (terminal rows, 90 days after they settle), and only with it. That includes the test email a person queued to their OWN address (a row of `awcms_email_messages`, address as written): it is NOT closed by the test-recipient allow-list retention of Issue #1829 (180 days), which holds third-party addresses as keyed hashes and never a person's own login address. ADR-0094 records this.

## Autonomous anonymisation of profiles and identifiers no account owns (Issue #1843, ADR-0188)

The same class, the part ADR-0184 left to a sub-issue. A profile (`awcms_profiles`, a customer, supplier or other party) or an identifier (`awcms_profile_identifiers`) that was soft-deleted 90 days ago or more, and that no account refers to, is anonymised by **`bun run data-lifecycle:retained-profile-anonymization:run`** (daily, `awcms_worker`) **with no checker**: the owner decided on 2026-12-07 that the permissioned, audited soft delete is the human act.

- **One writer.** `awcms_anonymize_retained_profiles` (`sql/940`, SECURITY DEFINER, owned by the NOLOGIN role `awcms_profile_anonymizer`) overwrites `display_name`/`legal_name` and the five value columns of the identifier (`normalized_value`, `value_hash`, `masked_value`, `value_encrypted`, `value_hash_keyed`) with the ADR-0094 sentinel, in one statement per kind. `awcms_worker` has EXECUTE on it and no table privilege.
- **The floor is in the database.** The owner role has UPDATE on those columns and `updated_at` only (never `deleted_at`), and RESTRICTIVE policies limit it to rows soft-deleted for 90 days or more and to the sentinel values, so an edited function body still cannot reach further.
- **"Due" is one function** (`awcms_retained_profile_eligible`): 90 days on the DATABASE clock, no `awcms_identities` row refers to the profile, not already erased, no active legal hold with no descriptor or on a `profile_identity.*` descriptor (the whole class pauses). Identifiers of a due profile follow it (`softDeleteParty` does not cascade). Rows are matched by their own id, never through an actor stamp.
- **A profile a live record still refers to is not due** (ADR-0188, fail-closed): an account (`awcms_identities`), a live supplier or employment, a WhatsApp message or an entity link keeps it, and the identifiers of such a profile do not follow it. The list is `domain/retained-profile-referrers.ts`; a test and a `security:readiness` check fail when a new foreign key to `awcms_profiles` is not registered. The UPDATE floors of the owner role carry the same exclusions plus the legal hold. Restoring an anonymised profile answers `409 PROFILE_ANONYMIZED`. Statutory retention of payroll and tax records is not covered by this job.
- **Bounded, no starvation.** At most 100 rows of each kind per pass, oldest first, erased rows drop out of the predicate; the job loops passes per tenant to a ceiling and reports `partial` when it hits it. One tenant's failure does not stop the others. The audit row carries counts only.
- **`--dry-run`** counts what a run would reach per tenant and writes nothing. The job ships registered but NOT active (`backlog: "review-before-first-run"`, owner decision of 2026-12-08, ADR-0188): its crontab line is commented out until the operator has read `--dry-run` per production tenant, because a row soft-deleted more than 90 days before the release is due on the first pass and is overwritten irreversibly. Activation procedure in ADR-0188.
- **People are told (Issue #2405).** `bun run data-lifecycle:erasure-notices:queue` (daily, also commented out until the first review) sends an e-mail from 7 days before the date. The sweep queues a second one in the transaction that erases. `sql/1191` refuses the erasure of somebody who was not told at least 72 hours before; somebody who cannot be told is erased on time and counted. After the erasure both jobs cancel an e-mail that should not go out any more and remove the address from the others. Who, what and when: [`data-lifecycle.md`](../../../docs/awcms/data-lifecycle.md#automatic-erasures-and-who-is-told).

## Configuration

One new env var: `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (doc 18) — the local/offline
archive adapter's filesystem root. Everything else (retention days, batch limits)
is owned by each descriptor in code, or by a delegated adopter's own existing env
var (e.g. `AUDIT_LOG_RETENTION_DAYS`) — never re-declared here.

## Known limitations

- **Delegated snapshots the worker cannot read (Issue #1040, resolved by
  #1042).** Per tenant, `data-lifecycle:archive-purge` records a dry-run backlog
  snapshot for every `delegated` descriptor. 25 inventory, procurement, HR and
  booking tables are deliberately NOT readable by `awcms_worker` (the payroll
  boundary keeps worker roles away from that data), so the snapshot does not
  `SELECT` them: it calls a count-only `SECURITY DEFINER` function from
  `sql/303` (`awcms_{inventory,procurement,hr_workforce,booking}_lifecycle_eligible_count(p_table,
p_tenant_id, p_cutoff)`), which returns ONE integer, the tenant's rows older
  than the cutoff. Held, purgeable and blocked are derived in TypeScript from
  that number and the legal-hold records, so no hold key enters SQL (these
  descriptors are all non-archivable, so eligible equals purgeable). The
  mapping is `DELEGATED_COUNT_FUNCTIONS` in
  `domain/known-unreadable-delegated.ts`. Safeguards: `search_path` pinned to
  `public, pg_temp`; `EXECUTE` granted to `awcms_worker` only; a dedicated
  NOLOGIN owner role per module with column-level `SELECT (tenant_id, cursor
column)` only; RLS untouched (tenant scoping relies on the caller's own `app.current_tenant_id` plus `p_tenant_id`; this adds no capability beyond the worker's existing per-tenant iteration and is not a boundary against the worker);
  static SQL per table, an unknown table raises `22023`. No payroll relation is
  involved. The snapshots are recorded as `completed` runs with counts.
  A failing descriptor is still isolated: it is logged
  (`data_lifecycle.descriptor_failed`, descriptor key and SQLSTATE only, never
  row data), recorded as a `dry_run` run with `status: failed` and
  `errorCount: 1`, and the pass continues, including to the generic descriptors.
  The same isolation applies to a generic descriptor that throws. The
  shrink-only baseline `KNOWN_UNREADABLE_DELEGATED_TABLES` is now EMPTY; the
  mechanism stays for a future descriptor the worker may not read. A snapshot
  failure is EXPECTED only when its table is in the baseline AND the SQLSTATE is
  `42501` (then counted as `knownUnreadableDelegated` and not making the job
  `partial`); anything else makes the job `partial` and exit non-zero.
  `data-lifecycle:worker-grants:check` fails on an unreadable delegated
  descriptor with neither a worker `SELECT` nor a mapped count function granted
  to the worker with a branch for its table, and on a stale baseline entry.
  Real purges are unaffected (each owning module's own job).
- **Cross-tenant/global-scope execution**: the archive/purge engine executes a
  `scope: "global"` descriptor only as `executionMode: "definer"`
  (`module_management.module_health_checks`), once per job run, with no run
  history row and no legal hold. A global descriptor of another mode is accepted
  by the registry validator and skipped, not silently mis-executed. The dry-run
  API stays tenant-scoped.
- **Cursor ties / near-ties within 1ms**: see "Timestamp precision" above — a
  narrow, documented edge case not exercised by any registered descriptor's real
  write pattern.
- **External object-storage archive adapter**: not implemented — `local_offline`
  only.
- ~~**No dedicated admin UI screen**~~ — landed: `/admin/data-lifecycle` renders
  the registry, the legal-hold ledger (place and release), the on-demand dry-run
  planner, and run history, and the module now declares its `navigation` entry.
  The screen never writes: reads reuse this module's own application functions
  inside one `withTenantOrThrow` transaction, and every mutation goes to the
  guarded `/api/v1/data-lifecycle/*` endpoints. `legal_hold.create` and
  `.release` are gated SEPARATELY there, because the SoD rule below makes
  holding both a `critical` conflict. Real archive/purge remains job-only — the
  screen has no control for it because there is no HTTP surface to call.
- **Partitioning is guidance only**: no automation.
- **Adopters**: `form_drafts` and `comments` ARE registered here — both declare
  real `dataLifecycle` descriptors (`form-drafts/module.ts`,
  `comments/module.ts`). This bullet used to read "unported in this base … not
  registered as adopters", the same sentence
  `tests/module-absence-claims.test.ts` was built to catch in skills; it sat one
  directory outside that gate's corpus until the corpus was widened to
  `src/modules/**`. `newsletter` is the only one still absent, and under
  ADR-0055 it is BUILT here with its own admission ADR, not ported.
