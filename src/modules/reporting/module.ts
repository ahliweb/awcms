import { defineModule } from "../_shared/module-contract";
import { softDeletedRowLifecycle } from "../_shared/soft-delete-retention";
import {
  ACCESS_AUDIT_METRIC_KEYS,
  ACCESS_AUDIT_SUMMARY_PROJECTION_KEY,
  EVENT_ACTIVITY_METRIC_KEYS,
  EVENT_ACTIVITY_PROJECTOR_CONSUMER_NAME,
  EVENT_ACTIVITY_REBUILD_STREAM_KEY,
  EVENT_ACTIVITY_SUMMARY_PROJECTION_KEY,
  MODULE_ACTIVITY_METRIC_KEYS,
  MODULE_ACTIVITY_SUMMARY_PROJECTION_KEY
} from "./domain/projection-keys";
import { REPORTING_PROJECTION_PERMISSIONS } from "./domain/projection-permissions";
import { PLATFORM_SECTION_AUDIT } from "../_shared/platform-sidebar-sections";

/**
 * Single source of truth for this module's `dataLifecycle` descriptor key
 * (Issue #1969): the descriptor below, the purge function and the legal-hold
 * question it asks all name the same string.
 */
export const REPORTING_EXPORT_RUNS_LIFECYCLE_KEY = "reporting.export_runs";

/**
 * Freshness policy shared by the two `cursor_table`-strategy projections
 * below: both poll a small, cheap-to-scan append-only table on the
 * `bun run reporting:projections:refresh` schedule (recommended every 2
 * minutes) — 5 minutes "current", 30 minutes "stale", 3 consecutive
 * failures "failed".
 */
const CURSOR_TABLE_FRESHNESS = {
  targetSeconds: 300,
  staleAfterSeconds: 1800,
  errorAfterConsecutiveFailures: 3
} as const;

/**
 * The event-driven projection updates on every dispatcher tick
 * (`domain-events:dispatch`, recommended every 30-60s) rather than its own
 * poll schedule, so its target freshness is tighter.
 */
const EVENT_DRIVEN_FRESHNESS = {
  targetSeconds: 120,
  staleAfterSeconds: 900,
  errorAfterConsecutiveFailures: 5
} as const;

export const reportingModule = defineModule({
  key: "reporting",
  name: "Management Reporting",
  version: "1.2.0",
  status: "active",
  description:
    "Generic management reporting views (tenant activity, access/audit summary, sync health, module usage, email queue health — Issue #499) built as live read-aggregations over tenant_admin, identity_access, sync_storage, and email tables, PLUS (Issue #753, epic #738 platform-evolution Wave 3) a module-contributed read-model PROJECTION mechanism: incremental cursor-based and domain-event-driven updates, idempotent rebuild, freshness/staleness signals, source reconciliation, and scheduled exports — wrapping two of the five live views above (access/audit summary, module activity) plus one new event-driven demonstration projection, without forcing every report onto a projection. Modul domain yang ditambahkan LANGSUNG di `src/modules/` (ADR-0034 mencabut jalur aplikasi-turunan) menambahkan view reporting domain-spesifiknya sendiri, dan boleh menyumbang projection descriptor-nya sendiri lewat `reportingProjections`, di atas basis ini.",
  dependencies: [
    "tenant_admin",
    "identity_access",
    "sync_storage",
    "email",
    // Issue #753 — the event-driven projection's rebuild path reads
    // `awcms_domain_events` directly (read-only, same posture
    // `data_lifecycle`'s "delegated" descriptors already established for
    // reading another module's table for dry-run/reconciliation
    // purposes) and its steady-state updates are driven by
    // `domain_event_runtime`'s dispatcher — a genuine lifecycle-ordering
    // dependency, not just a source-level import.
    "domain_event_runtime"
  ],
  api: {
    openApiPath: "openapi/modules/reporting.openapi.yaml",
    basePath: "/api/v1/reports"
  },
  // `/admin` (a CORE_NAV_ENTRIES item, owned by no module) renders four of
  // this module's five dashboard views. This entry is for the surface that
  // had no page at all: projection freshness/rebuild/reconciliation,
  // scheduled exports, and the fifth view, email queue health. Gated on
  // `projections.read` rather than `dashboard.read` — that is the permission
  // the largest part of the screen actually needs.
  navigation: [
    {
      labelKey: "admin.layout.nav_reporting",
      path: "/admin/reporting",
      sectionLabelKey: PLATFORM_SECTION_AUDIT,
      sectionScope: "shared",
      order: 76,
      requiredPermission: "reporting.projections.read"
    }
  ],
  permissions: [
    {
      activityCode: "dashboard",
      action: "read",
      description:
        "Read management reporting dashboard views (tenant activity, access/audit, sync health, module usage, email health)"
    },
    {
      activityCode: "projections",
      action: "read",
      description:
        "Read a projection's registry metadata, current snapshot value, and freshness status"
    },
    {
      activityCode: "projections",
      action: "rebuild",
      description: "Trigger or resume a full projection rebuild"
    },
    {
      activityCode: "projections",
      action: "analyze",
      description:
        "Trigger an on-demand reconciliation of a projection against its source control total"
    },
    {
      activityCode: "exports",
      action: "read",
      description:
        "Read scheduled export configs, export run history, and download a completed export"
    },
    {
      activityCode: "exports",
      action: "configure",
      description: "Create or disable a scheduled export config"
    },
    {
      activityCode: "exports",
      action: "export",
      description: "Manually trigger an export run for a projection"
    }
  ],
  /**
   * ADR-0094 wave 2 (Issue #557).
   *
   * A read-model is a projection of rows that answer for themselves elsewhere,
   * so nothing here is exported as the subject's own data — the operator who
   * ASKED for a report is the only person these tables name.
   *
   * `awcms_reporting_export_runs` is the one worth pausing on: an export file
   * can contain personal data about many people, and this table holds the path
   * to it. The file's contents are governed by the projection it came from and
   * by that run's own expiry, not by the requester's subject request — stated
   * here so a later reader does not mistake the stamp for coverage of the file.
   */
  subjectData: [
    {
      key: "reporting.reporting_export_runs",
      tableName: "awcms_reporting_export_runs",
      ownerModuleKey: "reporting",
      subjectColumns: [
        { column: "requested_by", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Report exports this person requested, and where the resulting file went. Their action, so it answers as their history; the exported FILE is not reached from here — it expires on its own run's schedule and is deleted with its row by reporting:exports:purge (Issue #1969).",
      redactedColumns: ["storage_path"]
    },
    {
      key: "reporting.reporting_rebuild_runs",
      tableName: "awcms_reporting_rebuild_runs",
      ownerModuleKey: "reporting",
      subjectColumns: [
        { column: "requested_by", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Projection rebuilds this person triggered, with the reason they gave. An operational act of theirs, kept as the record of who reprocessed what."
    },
    {
      key: "reporting.reporting_reconciliation_runs",
      tableName: "awcms_reporting_reconciliation_runs",
      ownerModuleKey: "reporting",
      subjectColumns: [
        { column: "requested_by", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Reconciliation checks this person ran and what they found. Held on the same terms as the rebuilds above."
    },
    {
      key: "reporting.reporting_scheduled_exports",
      tableName: "awcms_reporting_scheduled_exports",
      ownerModuleKey: "reporting",
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "deleted_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Recurring export schedules belonging to the tenant. A standing configuration, linked to a person only by who set it up."
    },
    {
      key: "reporting.reporting_projection_state",
      tableName: "awcms_reporting_projection_state",
      ownerModuleKey: "reporting",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Per-projection health: last attempt, last success, consecutive failures. Machine state about a pipeline, with no author column and nobody to match."
    },
    {
      key: "reporting.reporting_projection_cursors",
      tableName: "awcms_reporting_projection_cursors",
      ownerModuleKey: "reporting",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "How far each projection has read its stream. A resume point; erasing it would silently reprocess or skip history for every tenant on that projection."
    },
    {
      key: "reporting.reporting_projection_metrics",
      tableName: "awcms_reporting_projection_metrics",
      ownerModuleKey: "reporting",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Numeric counters per projection. Aggregates with no row-level link to any person."
    }
  ],
  jobs: [
    {
      command: "bun run reporting:projections:refresh",
      schedule: {
        mode: "cron",
        expression: "*/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Incrementally update every `cursor_table`-strategy projection for every active tenant (bounded cursor re-scan of each projection's declared source streams), and continue any in-progress rebuild's bounded passes.",
      recommendedSchedule: "Every 2 minutes via cron/systemd timer.",
      environmentNotes:
        "Pure PostgreSQL operation — no external network egress. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run reporting:exports:dispatch",
      schedule: {
        mode: "cron",
        expression: "3-59/15 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Generate a fresh export artifact for every enabled scheduled export config whose interval has elapsed, for every active tenant.",
      recommendedSchedule: "Every 15 minutes via cron/systemd timer.",
      environmentNotes:
        "Local filesystem write under REPORTING_EXPORT_ROOT_PATH — no external network egress. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run reporting:exports:purge",
      schedule: {
        mode: "cron",
        expression: "16 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Deletes export artifact files and their awcms_reporting_export_runs rows once expires_at is more than one day past (file first, then row; Issue #1969). Visits EVERY tenant, whatever its status. A legal hold on the tenant or on reporting.export_runs skips the tenant. Failed runs (NULL expires_at) are not touched.",
      recommendedSchedule:
        "Daily, off-peak. Run with --dry-run first to see how many runs are due per tenant.",
      environmentNotes:
        "Must run on the host that holds REPORTING_EXPORT_ROOT_PATH, with the same value and working directory as reporting:exports:dispatch: a stored path outside <root>/<tenantId>/ is refused, left in place and makes the run partial. Local filesystem and PostgreSQL only; safe in offline/LAN deployments. Already-expired artifacts are no longer downloadable (410), so the first run deletes data nobody can reach.",
      safeInOfflineLan: true
    }
  ],
  dataLifecycle: [
    softDeletedRowLifecycle({
      key: "reporting.scheduled_exports",
      tableName: "awcms_reporting_scheduled_exports",
      ownerModuleKey: "reporting",
      indexName:
        "awcms_reporting_scheduled_exports_tenant_deleted_idx (sql/1450).",
      keptWhile: [
        {
          noRowIn: "awcms_reporting_export_runs",
          match: { scheduled_export_id: "id" }
        }
      ]
    }),
    {
      // Issue #1969 (finding B-PERF-04): `expires_at` used to only refuse a
      // download. Delegated, not generic: the generic executor deletes rows
      // and has no notion of the artifact FILE the row points at, which is the
      // thing that holds the tenant's data and must go first.
      key: REPORTING_EXPORT_RUNS_LIFECYCLE_KEY,
      tableName: "awcms_reporting_export_runs",
      ownerModuleKey: "reporting",
      scope: "tenant",
      // The clock is the run's own expiry, written by the code that writes the
      // row from REPORTING_EXPORT_RETENTION_DAYS (default 7), not a creation
      // time: an operator who lengthens the artifact lifetime lengthens the
      // row's with it. A failed run has NULL here and is therefore never due.
      cursorColumn: "expires_at",
      retentionClass: "operational_queue",
      // One day AFTER expiry, not configurable: `retentionMinDays` is the floor
      // `sql/191` enforces on `awcms_worker` (a RESTRICTIVE DELETE policy on
      // `expires_at`), and min = default = max says a tenant cannot lengthen
      // or shorten it. The day absorbs the skew between the JS clock that wrote
      // `expires_at` and the database clock that compares with it; the
      // descriptor cannot say 0 either.
      retentionMinDays: 1,
      retentionMaxDays: 1,
      defaultRetentionDays: 1,
      partition: {
        eligible: false,
        rationale:
          "One row per generated export, bounded by (tenants x schedules x frequency x the artifact lifetime) because the purge deletes each row a day after its artifact expires. The existing (tenant_id, expires_at) index keeps the bounded oldest-first scan cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "The row is a manifest of a file that is itself deleted by the same pass; archiving the manifest would preserve a path and a checksum for an artifact that no longer exists, and the metrics it was built from live in the projection tables."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "The artifact file is deleted first, then the row, one day after expires_at. File first because the row holds the only pointer to the file: the reverse order would leave an unreachable artifact if the process died between the two, while this order leaves a row pointing at a missing file, which the next pass finishes. A run whose file cannot be removed is left in place and reported. A failed run has no artifact and a NULL expires_at, so it is not selected."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "expires_at"],
          purpose:
            "awcms_reporting_export_runs_expiry_idx (sql/015) for the oldest-first bounded scan and the dry-run count. No new index is added."
        }
      ],
      batchLimit: 1000,
      backupRestoreNotes:
        "The row is in ordinary full-database backup/restore; the artifact FILES live under REPORTING_EXPORT_ROOT_PATH and are NOT part of a database backup. Restoring an old backup revives rows whose file is gone: they stay expired, and the next purge deletes them again (a missing file is a success).",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run reporting:exports:purge",
        purgeFunctionRef:
          "src/modules/reporting/application/export-retention-purge.ts#purgeExpiredExportRuns",
        description:
          "Deletes each due run's artifact file (path confined to <REPORTING_EXPORT_ROOT_PATH>/<tenantId>/, never recursive, a missing file counts as removed) and then its row, in bounded batches, for every tenant whatever its status. Skips a tenant when a legal hold covers reporting.export_runs or the whole tenant (LegalHoldGuardPort), asked once, in the same transaction that selects the rows, removes the files and deletes the rows (Issue #1938), so no hold can commit between the check and the irreversible file removal. awcms_worker is additionally bound by sql/191 (a RESTRICTIVE DELETE floor on expires_at), pinned by security:readiness."
      }
    },
    {
      key: "reporting.rebuild_runs",
      tableName: "awcms_reporting_rebuild_runs",
      ownerModuleKey: "reporting",
      scope: "tenant",
      cursorColumn: "completed_at",
      retentionClass: "system_event",
      retentionMinDays: 30,
      retentionMaxDays: 1825,
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "One row per projection rebuild, started by an administrator. Low volume; the bounded purge on the (tenant, cursor) index is enough."
      },
      archive: {
        archivable: false,
        rationale:
          "Run history. The projections are rebuilt from their sources, not from these rows."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Owner decision of 31 December 2026 (Issue #1397): report run history is kept 180 days after the run ends."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "completed_at"],
          purpose:
            "awcms_reporting_rebuild_runs_tenant_completed_idx (sql/1430), the age purge."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore; no archive artifact exists.",
      executionMode: "generic",
      purgeableRows: {
        rows: "only",
        anyOf: [
          [{ column: "status", in: ["completed", "failed", "cancelled"] }]
        ],
        reason: "A running rebuild holds the one-at-a-time slot and stays."
      }
    },
    {
      key: "reporting.reconciliation_runs",
      tableName: "awcms_reporting_reconciliation_runs",
      ownerModuleKey: "reporting",
      scope: "tenant",
      cursorColumn: "executed_at",
      retentionClass: "system_event",
      retentionMinDays: 30,
      retentionMaxDays: 1825,
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "One row per reconciliation check. Low volume; the bounded purge on the (tenant, cursor) index is enough."
      },
      archive: {
        archivable: false,
        rationale: "Snapshots of a check; a new check can be run at any time."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Owner decision of 31 December 2026 (Issue #1397): report run history is kept 180 days."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "executed_at"],
          purpose:
            "awcms_reporting_reconciliation_runs_tenant_executed_idx (sql/1430), the age purge."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore; no archive artifact exists.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        reason: "A row is a finished check; it has no state."
      }
    }
  ],
  // Issue #753 — module-contributed read-model projection descriptors
  // this module owns. `reporting`'s own five live views are the only
  // projections registered in THIS PR (two wrapped, one new event-driven
  // demonstration) — a derived/domain module contributes its OWN entries
  // to its OWN `reportingProjections` array the same way, never by
  // editing this file.
  /**
   * ADR-0134: the steady-state updater of the `event_activity_summary`
   * projection below. Declared HERE, by the module that owns the projection,
   * rather than in `domain-event-runtime`'s registry file — `reporting` already
   * depends on `domain_event_runtime`, so this points the right way and the old
   * `domain_event_runtime -> reporting` import cycle is gone. Name unchanged
   * (`EVENT_ACTIVITY_PROJECTOR_CONSUMER_NAME`): the effect ledger is keyed by it.
   *
   * `runtime_effect_once` (default): the registry wraps `handle` in
   * `applyConsumerEffectOnce`. See `application/event-activity-projection.ts`
   * for the rebuild-deferral that makes `handle` THROW rather than no-op.
   */
  domainEventConsumers: [
    {
      name: EVENT_ACTIVITY_PROJECTOR_CONSUMER_NAME,
      description:
        "reporting module consumer — projects a sample.recorded domain event into awcms_reporting_projection_metrics' reporting.event_activity_summary/sample_recorded_count counter.",
      eventTypes: ["awcms.domain-event-runtime.sample.recorded"],
      eventVersions: ["1.0"],
      handle: async (tx, event, ctx) => {
        const { applyEventActivityProjectionIncrement } =
          await import("./application/event-activity-projection");
        await applyEventActivityProjectionIncrement(
          tx,
          ctx.tenantId,
          event.occurredAt
        );
      }
    }
  ],
  reportingProjections: [
    {
      key: ACCESS_AUDIT_SUMMARY_PROJECTION_KEY,
      version: 1,
      ownerModuleKey: "reporting",
      scope: "tenant",
      description:
        "All-time allow/deny/total ABAC decision counts, incrementally derived from awcms_abac_decision_logs (append-only — every decision is logged once and never updated, the ideal cursor_table source). RETENTION COUPLING (Issue #427, ADR-0072): since identity_access declares a dataLifecycle descriptor for that table, rows older than its window ARE deleted. The incremental counters are unaffected (they accumulate forward and are never recomputed), but a REBUILD reconstructs from surviving rows only — so after the first purge a rebuilt total is 'since the retention horizon', not all-time, and it will legitimately be smaller than the accumulated one. That is why the retention default is 365 days rather than 90. Wraps a subset of the existing live GET /api/v1/reports/access-audit view (that endpoint's separate 30-day WINDOWED counts are unaffected and remain live-aggregated — a sliding time window is not safely expressible as a monotonic increment-only cursor stream without day-bucketing, deliberately out of scope for this issue's demonstration).",
      source: {
        strategy: "cursor_table",
        streams: [
          {
            streamKey: "abac_decision_logs",
            tableName: "awcms_abac_decision_logs",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.allowCount,
                effect: "increment",
                matchColumn: "decision",
                matchValue: "allow"
              },
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.denyCount,
                effect: "increment",
                matchColumn: "decision",
                matchValue: "deny"
              },
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.totalCount,
                effect: "increment"
              }
            ]
          }
        ]
      },
      rebuildSource: {
        streams: [
          {
            streamKey: "abac_decision_logs",
            tableName: "awcms_abac_decision_logs",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.allowCount,
                effect: "increment",
                matchColumn: "decision",
                matchValue: "allow"
              },
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.denyCount,
                effect: "increment",
                matchColumn: "decision",
                matchValue: "deny"
              },
              {
                metricKey: ACCESS_AUDIT_METRIC_KEYS.totalCount,
                effect: "increment"
              }
            ]
          }
        ]
      },
      metricLabels: {
        [ACCESS_AUDIT_METRIC_KEYS.allowCount]: "Allow decisions (all-time)",
        [ACCESS_AUDIT_METRIC_KEYS.denyCount]: "Deny decisions (all-time)",
        [ACCESS_AUDIT_METRIC_KEYS.totalCount]: "Total decisions (all-time)"
      },
      requiredPermission: REPORTING_PROJECTION_PERMISSIONS.projectionsRead,
      freshness: CURSOR_TABLE_FRESHNESS,
      drillDownPath: "/api/v1/reports/access-audit",
      retentionClass:
        "Not separately registered with data_lifecycle in this issue — this projection's own tables (awcms_reporting_projection_*) are small per-tenant aggregate counters/cursors, not a high-volume table in the sense that registry targets.",
      batchLimit: 2000
    },
    {
      key: MODULE_ACTIVITY_SUMMARY_PROJECTION_KEY,
      version: 1,
      ownerModuleKey: "reporting",
      scope: "tenant",
      description:
        "Cumulative (all-time-created) identity and sync-node counts, incrementally derived from awcms_identities and awcms_sync_nodes — both tables this base never deletes or soft-deletes rows from, so a monotonic increment-only cursor exactly matches the live COUNT(*). A deliberately narrower, append-only-safe SUBSET of the existing live GET /api/v1/reports/module-usage view, which also reports office/profile counts (soft-deletable, correctness-unsafe for a naive increment-only cursor — see reporting/README.md for why those two rows are not wrapped here) and a global permissions-catalog count (not tenant-scoped at all).",
      source: {
        strategy: "cursor_table",
        streams: [
          {
            streamKey: "identities",
            tableName: "awcms_identities",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: MODULE_ACTIVITY_METRIC_KEYS.identitiesCount,
                effect: "increment"
              }
            ]
          },
          {
            streamKey: "sync_nodes",
            tableName: "awcms_sync_nodes",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: MODULE_ACTIVITY_METRIC_KEYS.syncNodesCount,
                effect: "increment"
              }
            ]
          }
        ]
      },
      rebuildSource: {
        streams: [
          {
            streamKey: "identities",
            tableName: "awcms_identities",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: MODULE_ACTIVITY_METRIC_KEYS.identitiesCount,
                effect: "increment"
              }
            ]
          },
          {
            streamKey: "sync_nodes",
            tableName: "awcms_sync_nodes",
            cursorColumn: "created_at",
            metrics: [
              {
                metricKey: MODULE_ACTIVITY_METRIC_KEYS.syncNodesCount,
                effect: "increment"
              }
            ]
          }
        ]
      },
      metricLabels: {
        [MODULE_ACTIVITY_METRIC_KEYS.identitiesCount]:
          "Identities (cumulative)",
        [MODULE_ACTIVITY_METRIC_KEYS.syncNodesCount]: "Sync nodes (cumulative)"
      },
      requiredPermission: REPORTING_PROJECTION_PERMISSIONS.projectionsRead,
      freshness: CURSOR_TABLE_FRESHNESS,
      drillDownPath: "/api/v1/reports/module-usage",
      retentionClass:
        "Not separately registered with data_lifecycle in this issue — see access_audit_summary's own retentionClass note above.",
      batchLimit: 2000
    },
    {
      key: EVENT_ACTIVITY_SUMMARY_PROJECTION_KEY,
      version: 1,
      ownerModuleKey: "reporting",
      scope: "tenant",
      description:
        "New (not a wrap of an existing report) event-driven demonstration projection: counts awcms.domain-event-runtime.sample.recorded domain events as they are delivered, via a registered domain_event_runtime consumer (Issue #742) rather than polling — proves the event-consumer incremental-update pathway end-to-end, reusing domain_event_runtime's own shared jobs/locks/batching/idempotency/retry/pause-resume machinery instead of building a second one. Rebuild recomputes directly from awcms_domain_events (the authoritative outbox table), never by re-triggering delivery — see application/projection-rebuild.ts's header comment.",
      source: {
        strategy: "domain_event",
        events: [
          // Matches domain-event-runtime/domain/event-type-registry.ts's
          // SAMPLE_RECORDED_EVENT_TYPE/VERSION exactly — deliberately a
          // literal here (not a cross-module import into module.ts) to
          // keep this module's dependency SURFACE limited to what
          // `dependencies`/the domain-event consumer registry already
          // declare; `domain-event-runtime.integration.test.ts`'s own
          // parity test independently guards that registry against
          // AsyncAPI, so a drift here would show up as this projection's
          // consumer simply never matching any real delivered event.
          {
            eventType: "awcms.domain-event-runtime.sample.recorded",
            eventVersion: "1.0"
          }
        ],
        consumerName: EVENT_ACTIVITY_PROJECTOR_CONSUMER_NAME
      },
      rebuildSource: {
        streams: [
          {
            streamKey: EVENT_ACTIVITY_REBUILD_STREAM_KEY,
            tableName: "awcms_domain_events",
            cursorColumn: "occurred_at",
            metrics: [
              {
                metricKey: EVENT_ACTIVITY_METRIC_KEYS.sampleRecordedCount,
                effect: "increment",
                matchColumn: "event_type",
                matchValue: "awcms.domain-event-runtime.sample.recorded"
              }
            ]
          }
        ]
      },
      metricLabels: {
        [EVENT_ACTIVITY_METRIC_KEYS.sampleRecordedCount]:
          "sample.recorded events processed"
      },
      requiredPermission: REPORTING_PROJECTION_PERMISSIONS.projectionsRead,
      freshness: EVENT_DRIVEN_FRESHNESS,
      drillDownPath: "/api/v1/domain-events/events",
      retentionClass:
        "Not separately registered with data_lifecycle in this issue — see access_audit_summary's own retentionClass note above.",
      batchLimit: 2000
    }
  ],
  // Issue #1397: legacy tables whose row count does not follow time or traffic.
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_reporting_projection_state",
        reason:
          "sql/015: the primary key is (tenant_id, projection_key), and the key comes from a projection descriptor in code. Each run upserts the same row. Grows only with tenants times projections; rows of a removed projection stay."
      },
      {
        table: "awcms_reporting_projection_cursors",
        reason:
          "sql/015: the primary key is (tenant_id, projection_key, stream_key), and both keys come from a projection descriptor in code. Each run upserts the same row. Grows only with tenants times declared streams; rows of a removed stream stay."
      },
      {
        table: "awcms_reporting_projection_metrics",
        reason:
          "sql/015: the primary key is (tenant_id, projection_key, metric_key), and both keys come from a projection descriptor in code. Counters are updated in place. Grows only with tenants times declared metrics; rows of a removed metric stay."
      }
    ]
  }
});
