import { defineModule } from "../_shared/module-contract";
import { PLATFORM_SECTION_PLATFORM } from "../_shared/platform-sidebar-sections";

/**
 * Lifecycle descriptor key (Issue #468). Exported so
 * `application/object-queue-purge.ts` names the same string the registry does —
 * a legal hold checked against a key nobody registered returns "not held"
 * forever and reads exactly like "no hold in place".
 */
export const OBJECT_SYNC_QUEUE_LIFECYCLE_KEY = "sync_storage.object_sync_queue";

/**
 * Lifecycle descriptor keys of the two PII-bearing sync tables (Issue #1695).
 * Exported for the same reason as the key above: the purge asks the legal-hold
 * guard about these exact strings.
 */
export const SYNC_INBOX_LIFECYCLE_KEY = "sync_storage.sync_inbox";
export const SYNC_CONFLICTS_LIFECYCLE_KEY = "sync_storage.sync_conflicts";

export const SYNC_NODE_NONCES_LIFECYCLE_KEY = "sync_storage.sync_node_nonces";

export const syncStorageModule = defineModule({
  key: "sync_storage",
  name: "Sync Storage",
  version: "1.0.0",
  status: "active",
  type: "system",
  description:
    "Offline-first sync nodes, outbox/inbox event exchange, HMAC-signed push/pull with anti-replay, optimistic-concurrency conflict tracking, and an object sync upload queue with an internal dispatcher. Node-to-node endpoints authenticate machine-to-machine via HMAC (X-AWCMS-Node-ID/Timestamp/Signature) gated by AWCMS_SYNC_ENABLED; the admin surfaces (nodes, conflicts, object-queue) are session-authenticated and ABAC-guarded. Ported from awcms-mini's proven `sync-storage` module. See `README.md` for full design rationale.",
  dependencies: ["tenant_admin"],
  permissions: [
    {
      activityCode: "node_management",
      action: "read",
      description: "Read sync node registrations"
    },
    {
      activityCode: "node_management",
      action: "update",
      description: "Activate/deactivate or rename a sync node"
    },
    {
      activityCode: "node_management",
      action: "create",
      description: "Create a sync node that signs only with its own key"
    },
    {
      activityCode: "node_keys",
      action: "create",
      description:
        "Issue the signing key of a sync node, shown once, and set a node back to the shared secret — audited, high-risk",
      requiresMfaEnrolment: true
    },
    {
      activityCode: "node_keys",
      action: "revoke",
      description: "Revoke the signing key of a sync node — audited"
    },
    {
      activityCode: "conflict_resolution",
      action: "read",
      description: "Read sync conflicts"
    },
    {
      activityCode: "conflict_resolution",
      action: "approve",
      description: "Resolve sync conflicts"
    },
    {
      activityCode: "object_queue",
      action: "read",
      description: "Read object sync queue entries"
    },
    {
      activityCode: "object_queue",
      action: "retry",
      description: "Manually retry a failed object sync queue entry"
    }
  ],
  /** Slice 4 of ADR-0200 builds these on `/admin/sync`. */
  screensPending: [
    {
      permission: "sync_storage.node_management.create",
      reason: "no create-node dialog on /admin/sync yet (ADR-0200 slice 4)"
    },
    {
      permission: "sync_storage.node_keys.create",
      reason: "no issue-key dialog on /admin/sync yet (ADR-0200 slice 4)"
    },
    {
      permission: "sync_storage.node_keys.revoke",
      reason: "no revoke dialog on /admin/sync yet (ADR-0200 slice 4)"
    }
  ],
  api: {
    openApiPath: "openapi/modules/sync-storage.openapi.yaml",
    basePath: "/api/v1/sync"
  },
  // Gated on `node_management.read`: nodes are the first panel and the thing
  // an operator opens this page for. The push/pull/object protocol endpoints
  // have no entry and never will — those are called by a node with an HMAC
  // signature, not by an administrator with a session.
  navigation: [
    {
      labelKey: "admin.layout.nav_sync",
      path: "/admin/sync",
      sectionLabelKey: PLATFORM_SECTION_PLATFORM,
      sectionScope: "shared",
      order: 64,
      requiredPermission: "sync_storage.node_management.read"
    }
  ],
  jobs: [
    {
      command: "bun run sync:objects:dispatch",
      schedule: {
        mode: "cron",
        expression: "1-59/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Drain the due object sync upload queue (claim-lease, retry/backoff, circuit breaker) for every active tenant.",
      recommendedSchedule: "Every 1-2 minutes via cron/systemd timer.",
      environmentNotes:
        "No-op when R2 is disabled (STORAGE_DRIVER=local) — safe to schedule regardless of deployment profile.",
      safeInOfflineLan: true
    },
    {
      command: "bun run sync:objects:purge",
      schedule: {
        mode: "cron",
        expression: "35 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete terminal object sync queue rows past their retention window (legal-hold gated, bounded batches).",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Runs regardless of STORAGE_DRIVER: a deployment that switched back to local storage still holds rows from when R2 was on, and those are exactly the ones nothing else will ever clean up.",
      safeInOfflineLan: true
    },
    {
      command: "bun run sync:retention:purge",
      schedule: {
        mode: "cron",
        expression: "47 3 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "Both clocks describe facts already in the past (received_at, resolved_at), so every inbox row received more than 90 days ago and every conflict resolved more than 90 days ago is due on the first pass and is deleted at once and irreversibly. Owner decision of 2026-12-10 (Issue #1695): the operator reviews `--dry-run` per production tenant first, then enables the crontab line."
      },
      purpose:
        "Deletes sync inbox rows 90 days after received_at (whatever their status, processed or not) and RESOLVED sync conflicts 90 days after resolved_at; an open conflict is never deleted (Issue #1695, class Antrean/arsip). Visits EVERY tenant, whatever its status: an inactive or suspended tenant's expired rows are purged like any other's. A legal hold on the tenant or on a sync_storage descriptor skips that table for the tenant. The push batches are not part of this job (data-lifecycle:archive-purge deletes them after 90 days): to keep what a node sent, hold sync_storage.sync_push_batches together with sync_storage.sync_inbox and sync_storage.sync_conflicts.",
      recommendedSchedule:
        "Daily, off-peak. Run with --dry-run first to see how many rows are due per tenant.",
      environmentNotes:
        "Database-only operation, no external network dependency. REQUIRES WORKER_DATABASE_URL and the awcms_worker role: the job refuses to start otherwise (without it the worker client falls back to DATABASE_URL, awcms_app, which has no DELETE on these tables after sql/991, and an owner or superuser URL would bypass the retention floor). Runs as awcms_worker, which holds SELECT on four columns per table and DELETE bounded by a RESTRICTIVE per-row floor (sql/990, pinned by security:readiness); it holds no INSERT or UPDATE on either table. A tenant whose purge fails does not stop the tenants after it; the run ends partial with a non-zero exit.",
      safeInOfflineLan: true
    }
  ],
  /**
   * Issue #468, ADR-0072. ONE descriptor, because this module now owns one
   * high-volume table.
   *
   * It used to own two on paper. `awcms_sync_outbox` had **zero producers
   * repo-wide** — nothing INSERTed into it, so `POST /api/v1/sync/pull`, its
   * only reader, could never return anything but an empty list. A retention
   * descriptor for it would have been fiction twice over: a terminal-status
   * predicate that could never match, on a table that could not grow.
   * ADR-0077 answered the question that actually mattered — whether it should
   * exist at all — and retired it (`sql/099`); `/sync/pull` now reads
   * `awcms_domain_events`, this repo's one transactional outbox.
   *
   * ## Why `delegated`
   *
   * When this was written the generic purge deleted by age alone; it can test
   * the state of a row since Issue #2434 (`purgeableRows`). Age alone would
   * delete uploads that have not happened yet, including rows in `sending`,
   * which are claimed by a dispatcher pass whose lease is the only thing that
   * recovers them.
   */
  /**
   * ADR-0094 wave 2 (Issue #557) — offline sync moves other modules' rows
   * between nodes. The payloads can carry anything, but they are keyed by
   * aggregate rather than by person, so only the conflict resolver is reachable.
   */
  subjectData: [
    {
      key: "sync_storage.sync_conflicts",
      tableName: "awcms_sync_conflicts",
      ownerModuleKey: "sync_storage",
      subjectColumns: [{ column: "resolved_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Sync conflicts and how they were settled. `payload_json` is another module's row rather than the resolver's data; the person here is whoever made the call, and that decision must survive as the record of why the two sides diverged. Retention (Issue #1695): a resolved conflict is deleted 90 days after `resolved_at`, an open one never; `payload_json` and `resolution_note` have an unknown PII status and are HELD (no PII-free claim, no per-column anonymisation). The resolve endpoint also copies `resolution_note` into the audit event attributes (`{ resolution, note }`) in the same transaction, and `note` is not a redaction key, so that copy of operator-written text outlives the conflict row for the whole audit retention (audit M-2 of PR #1951; the endpoint is unchanged in this change).",
      redactedColumns: ["payload_json"]
    },
    {
      key: "sync_storage.sync_inbox",
      tableName: "awcms_sync_inbox",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Inbound sync payloads awaiting application, keyed by node, batch and aggregate. The row's subject is whatever the OWNING module's table says it is; there is no person column here to match, and that owning table answers for itself. Retention (Issue #1695): a row is deleted 90 days after `received_at`, processed or not; `payload_json` has an unknown PII status and is HELD (no PII-free claim, no per-column anonymisation).",
      redactedColumns: ["payload_json"]
    },
    {
      key: "sync_storage.sync_nodes",
      tableName: "awcms_sync_nodes",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Registered offline nodes — a code, a name and last-seen timestamps. A node is a machine, and this row names no operator."
    },
    {
      key: "sync_storage.sync_node_keys",
      tableName: "awcms_sync_node_keys",
      ownerModuleKey: "sync_storage",
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "revoked_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "One signing key of a sync node (ADR-0200). The people are the administrators who issued and revoked it, and that record must survive as who had which key and when. The key is a machine's, stored encrypted, and erased on revocation.",
      redactedColumns: ["ciphertext", "revoke_reason"]
    },
    {
      key: SYNC_NODE_NONCES_LIFECYCLE_KEY,
      tableName: "awcms_sync_node_nonces",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The nonces of signed requests of a sync node, kept to refuse a replay and deleted a day after they expire. A node is a machine; no person is in the row."
    },
    {
      key: "sync_storage.sync_push_batches",
      tableName: "awcms_sync_push_batches",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Per-batch counters for a push from a node. Transport bookkeeping with no person in it."
    },
    {
      key: "sync_storage.sync_aggregate_versions",
      tableName: "awcms_sync_aggregate_versions",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The current version per aggregate, used to detect conflicts. Losing a row would make the next sync mis-order or silently overwrite; it names nobody."
    },
    {
      key: "sync_storage.object_sync_queue",
      tableName: "awcms_object_sync_queue",
      ownerModuleKey: "sync_storage",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Binary objects queued for upload from a node — an object key, a local path and retry state. Keyed by object, never by uploader."
    }
  ],
  /** ADR-0200 section 9: the key record stays; there are few of them. */
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_sync_node_keys",
        reason:
          "ADR-0200 section 9: at most two keys of a node are live, and the ciphertext of an ended key is erased. The row stays as the record of who had which key and when; keys are issued by hand, so there are few."
      }
    ]
  },
  dataLifecycle: [
    {
      key: OBJECT_SYNC_QUEUE_LIFECYCLE_KEY,
      tableName: "awcms_object_sync_queue",
      ownerModuleKey: "sync_storage",
      scope: "tenant",
      // `created_at`, unlike the email and push queues' `updated_at`, and the
      // difference is forced by the schema: this table has no `updated_at`
      // column. `uploaded_at` exists but is NULL for every `failed` row, so a
      // cursor on it would make failures immortal — the one class of row an
      // operator most wants bounded.
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      // Longer than the email queue's window is short: a `failed` upload is the
      // record of a file that never reached object storage, and reconciling
      // that against the media library is not a same-week activity.
      defaultRetentionDays: 90,
      partition: {
        eligible: false,
        rationale:
          "Bounded by (uploads attempted), and drained continuously by the dispatcher — the live set is small and the historical tail is deleted rather than kept. The unique (tenant_id, node_id, object_key) upsert key also means a re-attempted upload reuses its row instead of adding one."
      },
      archive: {
        archivable: false,
        rationale:
          "The row describes a transfer, not a document: object key, checksum, byte size, and where it was read from. The OBJECT itself lives in R2 under its own lifecycle, and `media_library` holds the registry entry that gives it meaning. Archiving the queue row would preserve a local filesystem path long after the file behind it is gone."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Only terminal rows (`sent`/`failed`) are eligible; `pending` and `sending` are work. Nothing to anonymize — `local_path` is a server-side path, not user data, and it is exactly what stops being meaningful once the row is history."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "status", "created_at"],
          purpose:
            "awcms_object_sync_queue_tenant_status_created_idx (sql/012) — declared DESC, which serves this purge's ascending scan without a sort because PostgreSQL reads a btree backwards. No new index is added: the one the admin listing already needed is exactly the purge's path."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. Restoring an old backup revives rows that were terminal at backup time — they stay terminal, because status is stored rather than recomputed. A row restored in `sending` is re-claimed by the next dispatcher pass once its lease (`next_retry_at`) is past, the same path a worker crash takes.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run sync:objects:purge",
        purgeFunctionRef:
          "src/modules/sync-storage/application/object-queue-purge.ts#purgeObjectSyncQueue",
        description:
          "Deletes terminal (`sent`/`failed`) queue rows older than the cutoff in bounded batches. Skips the whole step when a legal hold covers sync_storage.object_sync_queue."
      }
    },
    {
      // Issue #1695, owner decision of 2026-12-10, class "Antrean/arsip": the
      // row goes 90 days after `received_at`, processed or not. Replaces the
      // ledger entry (`TABLES_PREDATING_THE_RULE`) for `awcms_sync_inbox`.
      // Delegated, not generic: the purge ignores `status` on purpose, but the
      // conflicts descriptor below must not, and the two share one job.
      key: SYNC_INBOX_LIFECYCLE_KEY,
      tableName: "awcms_sync_inbox",
      ownerModuleKey: "sync_storage",
      scope: "tenant",
      cursorColumn: "received_at",
      retentionClass: "operational_queue",
      // The window is not configurable. `retentionMinDays` is the floor
      // `sql/990` enforces on `awcms_worker` (a RESTRICTIVE DELETE policy on
      // `received_at`), and min = default = max says a tenant cannot lengthen
      // or shorten it: changing the window is a migration.
      retentionMinDays: 90,
      retentionMaxDays: 90,
      defaultRetentionDays: 90,
      partition: {
        eligible: false,
        rationale:
          "Inbound batches from offline nodes, written by the push endpoint and deleted after 90 days, so the live set is bounded by 90 days of pushes. The (tenant_id, received_at) index keeps the bounded oldest-first delete cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "The row is a transport copy of another module's row, whose own table is the record. `payload_json` has an unknown PII status and is HELD, so an archive would preserve exactly what the 90-day deletion removes."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Deleted whole 90 days after received_at, whatever the status (received, applied or rejected): the owner chose the received time as the clock, so a row the derived application never processed goes with the rest. `payload_json` (unknown PII status) is HELD: no PII-free claim and no per-column anonymisation, the row policy still applies."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "received_at"],
          purpose:
            "awcms_sync_inbox_tenant_received_idx (sql/990) for the oldest-first bounded delete and the dry-run count."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. A backup taken before the 90-day mark still holds the row for as long as that backup is kept: backup retention is the operator's own control, not a statement this descriptor can make. Restoring an old backup revives rows past the window, and the next purge run deletes them again.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run sync:retention:purge",
        purgeFunctionRef:
          "src/modules/sync-storage/application/sync-retention-purge.ts#purgeSyncInbox",
        description:
          "Deletes inbox rows received more than 90 days ago in bounded batches, for every tenant whatever its status (no active-tenant filter). Skips the table for a tenant when a legal hold covers sync_storage.sync_inbox or the whole tenant (LegalHoldGuardPort). awcms_worker is additionally bound by sql/990 (column-only SELECT, no INSERT or UPDATE, a RESTRICTIVE DELETE floor on received_at), pinned by security:readiness."
      }
    },
    {
      // Issue #1695, owner decision of 2026-12-10, class "Antrean/arsip": a
      // RESOLVED conflict goes 90 days after `resolved_at`; an open one never.
      // Replaces the ledger entry for `awcms_sync_conflicts`. Delegated because
      // the generic purge deleted by age alone when this was written (until
      // Issue #2434) and would have deleted open conflicts.
      key: SYNC_CONFLICTS_LIFECYCLE_KEY,
      tableName: "awcms_sync_conflicts",
      ownerModuleKey: "sync_storage",
      scope: "tenant",
      // NULL while a conflict is open, which is what keeps an open conflict out
      // of any age comparison on it.
      cursorColumn: "resolved_at",
      retentionClass: "operational_queue",
      retentionMinDays: 90,
      retentionMaxDays: 90,
      defaultRetentionDays: 90,
      partition: {
        eligible: false,
        rationale:
          "One row per detected divergence, resolved by an operator and deleted 90 days later; open conflicts are work and stay. Low volume next to the inbox. The partial (tenant_id, resolved_at) index over resolved rows keeps the bounded delete cheap."
      },
      archive: {
        archivable: false,
        rationale:
          "The row carries another module's row (`payload_json`) and a free-text `resolution_note`, both of unknown PII status and HELD: an archive would preserve exactly what the 90-day deletion removes."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Deleted whole 90 days after resolved_at, and ONLY when status = 'resolved': an open conflict is never deleted, at any age (a purge by age alone would delete it, which is why this is delegated). `payload_json` and `resolution_note` (unknown PII status) are HELD: no PII-free claim and no per-column anonymisation, the row policy still applies. The resolve endpoint also copies `resolution_note` into the audit event attributes (`{ resolution, note }`) in the same transaction, and `note` is not a redaction key, so that copy of operator-written text outlives the conflict row for the whole audit retention (audit M-2 of PR #1951; the endpoint is unchanged in this change)."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "resolved_at"],
          purpose:
            "awcms_sync_conflicts_resolved_idx (sql/990, partial: WHERE status = 'resolved') for the oldest-first bounded delete and the dry-run count."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. A backup taken before the 90-day mark still holds the row for as long as that backup is kept: backup retention is the operator's own control, not a statement this descriptor can make. Restoring an old backup revives resolved rows past the window, and the next purge run deletes them again; open conflicts are restored as open.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run sync:retention:purge",
        purgeFunctionRef:
          "src/modules/sync-storage/application/sync-retention-purge.ts#purgeSyncConflicts",
        description:
          "Deletes RESOLVED conflicts resolved more than 90 days ago in bounded batches, for every tenant whatever its status (no active-tenant filter); an open conflict is never selected. Skips the table for a tenant when a legal hold covers sync_storage.sync_conflicts or the whole tenant (LegalHoldGuardPort). awcms_worker is additionally bound by sql/990 (column-only SELECT, no INSERT or UPDATE, a RESTRICTIVE DELETE floor on status and resolved_at), pinned by security:readiness. The runtime role cannot back-date the clock the floor rests on: sql/997 revokes its UPDATE on the inbox and sql/998 guards its UPDATE of a conflict (a resolved row is final, a row is resolved only at the database clock)."
      }
    },
    {
      key: "sync_storage.sync_push_batches",
      tableName: "awcms_sync_push_batches",
      ownerModuleKey: "sync_storage",
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 90,
      retentionMaxDays: 90,
      defaultRetentionDays: 90,
      partition: {
        eligible: false,
        rationale:
          "One row per push batch of a sync node; the 90-day window bounds it without partitioning."
      },
      archive: {
        archivable: false,
        rationale: "Transport bookkeeping: counts per batch, no payload."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Owner decision of 31 December 2026 (Issue #1397): kept 90 days. A node that resends a batch older than that is processed as a new one, as with its inbox rows, which sync:retention:purge also deletes at 90 days."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_sync_push_batches_tenant_created_idx (sql/1430), the age purge."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore; no archive artifact exists.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        reason: "A row records a finished push; it has no state."
      }
    },
    {
      // ADR-0200 sections 6 and 9 (sql/1710). Deleted by the generic purge.
      key: SYNC_NODE_NONCES_LIFECYCLE_KEY,
      tableName: "awcms_sync_node_nonces",
      ownerModuleKey: "sync_storage",
      scope: "tenant",
      cursorColumn: "expires_at",
      retentionClass: "operational_queue",
      retentionMinDays: 1,
      retentionMaxDays: 30,
      defaultRetentionDays: 1,
      partition: {
        eligible: false,
        rationale:
          "One row per version 3 request, deleted a day after it expires, so the live set is bounded by about a day of requests."
      },
      archive: {
        archivable: false,
        rationale: "An expired nonce carries no evidence of anything."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Expired rows are deleted; awcms_worker holds SELECT and DELETE only (sql/1710)."
      },
      legalHold: { applicable: false, precedence: "not_applicable" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "expires_at"],
          purpose:
            "awcms_sync_node_nonces_expiry_idx (sql/1710), the age purge."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Replay protection for 30 minutes; a restored row is past its end and is deleted by the next run.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        stateColumns: ["expires_at"],
        reason:
          "The cursor is the end of the nonce, so an old row is always over."
      }
    }
  ]
});
