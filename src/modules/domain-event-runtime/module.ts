import { defineModule } from "../_shared/module-contract";
import { archivedHistoryLifecycle } from "../_shared/soft-delete-retention";
import {
  SAMPLE_RECORDED_EVENT_TYPE,
  SAMPLE_RECORDED_EVENT_VERSION
} from "./domain/event-type-registry";
import { PLATFORM_SECTION_AUDIT } from "../_shared/platform-sidebar-sections";

/**
 * Lifecycle descriptor key (Issue #468). Exported so
 * `application/delivery-retention-purge.ts` names the same string the registry
 * does — a legal hold checked against a key nobody registered returns "not
 * held" forever and reads exactly like "no hold in place".
 */
export const DOMAIN_EVENT_DELIVERIES_LIFECYCLE_KEY =
  "domain_event_runtime.deliveries";

/**
 * Lifecycle descriptor key for `awcms_domain_events` (Issue #1694). Exported so
 * `application/event-retention-purge.ts` checks the legal hold against the same
 * string the registry carries.
 */
export const DOMAIN_EVENTS_LIFECYCLE_KEY = "domain_event_runtime.events";

/**
 * Lifecycle descriptor key for `awcms_idempotency_keys` (Issue #1034, ADR-0145).
 *
 * The table was created by this module's `sql/009` as the shared store for the
 * standard `Idempotency-Key` wrapper, so the descriptor lives here. The purge
 * itself is the generic engine's (`data-lifecycle:archive-purge`).
 */
export const IDEMPOTENCY_KEYS_LIFECYCLE_KEY =
  "domain_event_runtime.idempotency_keys";

/**
 * Default horizon for an idempotency record, in days.
 *
 * Two floors drive the minimum. The deploy-straddle guard in
 * `findIdempotencyRecord` (ADR-0145) refuses a `legacy:unscoped` row younger
 * than 24 hours, so a purge shorter than that would silently remove the guard.
 * And a client retries a mutation in minutes to hours, not weeks, so 30 days
 * is the longest retry window that is still sensible. A record past it is a
 * replay cache nobody can use, kept only at the cost of table size and of a
 * cached response body that may echo personal data.
 */
export const IDEMPOTENCY_KEYS_DEFAULT_RETENTION_DAYS = 30;

export const domainEventRuntimeModule = defineModule({
  key: "domain_event_runtime",
  name: "Domain Event Runtime",
  version: "0.1.0",
  status: "active",
  description:
    "Transactional, versioned domain-event outbox and dispatcher. Provider-neutral, generic multi-consumer infrastructure — one event can fan out to MANY registered consumers, with explicit per-aggregate/order-key ordering (never a global total order). Producers call `application/append-domain-event.ts`'s `appendDomainEvent` inside their OWN business transaction (same-commit outbox write, ADR-0006 compliant: no external call happens there). The consumer registry (`infrastructure/consumer-registry.ts`) is BUILT from every module's descriptor-declared `domainEventConsumers` (ADR-0134) — reviewed source code, never database state — and decides fan-out at publish time; `application/dispatch-domain-events.ts` (`bun run domain-events:dispatch`, built on the shared worker runner `src/lib/jobs/job-runner.ts`) claims/executes/finalizes deliveries with per-order-key ordering, exponential backoff, and dead-letter handling. Dead-lettered deliveries can be replayed by a permission-gated, reason-required, audited, idempotent admin action (`application/delivery-replay.ts`). Ships exactly one self-contained reference event type (`sample.recorded`, `domain/event-type-registry.ts`) and two representative consumers (a same-process cross-module audit projector, and a self-contained reporting/read-model activity-rollup projection) to exercise the full mechanism end-to-end — real producer/consumer wiring for domain modules is intentionally deferred to follow-up work. An optional broker adapter port (`infrastructure/broker-adapter-port.ts`) is defined for future out-of-process delivery; no external broker is required or registered by default — PostgreSQL/in-process dispatch is the only implemented path, so offline/LAN deployments are unaffected. Ported from awcms-mini's proven `domain-event-runtime` module. See `README.md` for full design rationale.",
  dependencies: ["tenant_admin", "identity_access", "logging"],
  type: "system",
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: ["awcms.domain-event-runtime.sample.recorded"],
    subscribes: ["awcms.domain-event-runtime.sample.recorded"]
  },
  /**
   * The two reference consumers (ADR-0134). Names are byte-identical to the
   * ones the static registry used: they key delivery rows and the effect
   * ledger, so a rename would re-run every effect. The audit projector keeps its
   * `logging.` prefix although it is declared here — it predates the
   * `<owning module>.<role>` convention, and the effect it performs is this
   * module's own sample event projected into `logging`'s public
   * `recordAuditEvent`.
   *
   * Both rely on `runtime_effect_once` (the default): the registry wraps
   * `handle` in `applyConsumerEffectOnce`.
   */
  domainEventConsumers: [
    {
      name: "logging.sample_event_audit_projector",
      description:
        "Reference same-process cross-module consumer — projects a sample.recorded domain event into the logging module's audit trail via recordAuditEvent.",
      eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
      eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
      handle: async (tx, event, ctx) => {
        const { projectSampleEventToAuditTrail } =
          await import("./application/sample-consumers");
        await projectSampleEventToAuditTrail(tx, event, ctx);
      }
    },
    {
      name: "domain_event_runtime.activity_rollup_projector",
      description:
        "Reference reporting/read-model projection consumer — maintains a per-tenant/day/event-type activity rollup (awcms_domain_event_activity_daily) for operational dashboards.",
      eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
      eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
      handle: async (tx, event, ctx) => {
        const { applyActivityRollupIncrement } =
          await import("./application/sample-consumers");
        await applyActivityRollupIncrement(tx, event, ctx);
      }
    }
  ],
  permissions: [
    {
      activityCode: "events",
      action: "read",
      description:
        "Read domain event outbox entries (redacted payload projections only)"
    },
    {
      activityCode: "deliveries",
      action: "read",
      description:
        "Read domain event consumer delivery/attempt status, including dead-lettered deliveries"
    },
    {
      activityCode: "deliveries",
      action: "replay",
      description:
        "Replay a dead-lettered domain event delivery to a registered consumer"
    },
    {
      activityCode: "consumers",
      action: "read",
      description: "Read the domain event consumer registry and pause state"
    },
    {
      activityCode: "consumers",
      action: "manage",
      description: "Pause or resume a domain event consumer"
    }
  ],
  api: {
    openApiPath: "openapi/modules/domain-event-runtime.openapi.yaml",
    basePath: "/api/v1/domain-events"
  },
  // Gated on `consumers.read` rather than `events.read`: the consumer table is
  // the part an operator opens this page FOR — a stuck or paused consumer is
  // what makes an event never arrive — and it is the first panel rendered.
  navigation: [
    {
      labelKey: "admin.layout.nav_domain_events",
      path: "/admin/domain-events",
      sectionLabelKey: PLATFORM_SECTION_AUDIT,
      sectionScope: "shared",
      order: 78,
      requiredPermission: "domain_event_runtime.consumers.read"
    }
  ],
  jobs: [
    {
      command: "bun run domain-events:dispatch",
      schedule: {
        mode: "cron",
        expression: "* * * * *",
        backlog: "bounded"
      },
      purpose:
        "Claim/execute/finalize due awcms_domain_event_deliveries rows for every active tenant and every registered consumer, applying per-order-key ordering, exponential backoff, and dead-letter transitions. A no-op tick when there is no due backlog.",
      recommendedSchedule: "Every 30-60 seconds via cron/systemd timer.",
      environmentNotes:
        "Pure PostgreSQL/in-process operation — no external network egress, no optional broker required. Safe in offline/LAN deployments. Runs every consumer EXCEPT those declared `requiresEmailRing: true` (those run in domain-events:dispatch-email) and holds no e-mail recipient-hash ring (Issue #1869).",
      safeInOfflineLan: true
    },
    {
      command: "bun run domain-events:dispatch-email",
      schedule: {
        mode: "cron",
        expression: "* * * * *",
        backlog: "bounded"
      },
      purpose:
        "Same claim/execute/finalize loop as domain-events:dispatch, for the registered consumers that ENQUEUE e-mail (descriptor `requiresEmailRing: true`, today hr_workforce's attendance-correction settler). The only dispatcher whose environment holds EMAIL_RECIPIENT_HASH_KEYS; with EMAIL_ENABLED=true and no usable ring it refuses to start so no pending work is consumed. A no-op tick when there is no due backlog.",
      recommendedSchedule:
        "Every 30-60 seconds via cron/systemd timer, the same cadence as domain-events:dispatch.",
      environmentNotes:
        "Pure PostgreSQL/in-process operation — no external network egress. Needs EMAIL_RECIPIENT_HASH_KEYS when EMAIL_ENABLED=true (job-scoped, ADR-0179 section 2). Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run domain-events:deliveries:purge",
      schedule: {
        mode: "cron",
        expression: "25 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete settled (`delivered`/`skipped`) delivery rows past their retention window, never dead-lettered ones and never a row a replay still references (legal-hold gated, bounded batches).",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Pure PostgreSQL — no network egress. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run domain-events:events:purge",
      schedule: {
        mode: "cron",
        expression: "50 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete outbox events (`awcms_domain_events`) recorded more than 120 days ago that no delivery row names any more, for EVERY tenant including suspended ones (legal-hold gated, bounded batches, per-tenant failure isolation, non-zero exit on failure). Never an event with a pending, dead-lettered or replayed delivery; keeps replicable-type events until every active sync node has pulled them.",
      recommendedSchedule:
        "Daily, off-peak, AFTER `domain-events:deliveries:purge` (03:25): an event becomes eligible only once its deliveries are gone.",
      environmentNotes:
        "Pure PostgreSQL — no network egress. Safe in offline/LAN deployments. Runs as `awcms_worker` (the DELETE is bounded by `sql/993`).",
      safeInOfflineLan: true
    }
  ],
  /**
   * Issue #468, ADR-0072. The deliveries descriptor; the module's other tables
   * that stay off the lifecycle engine are a scope statement rather than an
   * oversight.
   *
   * `awcms_domain_events` — the parent, holding the payloads — is the larger
   * half of the disk problem. It was deliberately left out of THIS descriptor
   * (deleting deliveries does not shrink it, and how long an event PAYLOAD is
   * worth keeping is a different question from how long a delivery RECEIPT
   * is) and is described by its own descriptor below (Issue #1694): events go
   * only after their deliveries.
   *
   * ## `dead_letter` is excluded, and it is the trap
   *
   * It LOOKS terminal — the dispatcher will never retry one on its own — and it
   * is precisely the row an operator opens the console to find and replay. A
   * window that swept it would delete the work AND its evidence, and the
   * deletion would be indistinguishable from the queue having drained cleanly.
   */
  /**
   * ADR-0094 wave 2 (Issue #557).
   *
   * `awcms_domain_events` is the only table in the base that reaches a person
   * BOTH ways — `actor_tenant_user_id` and `actor_profile_id` — which is
   * exactly the case `subjectColumns` being a list exists for.
   */
  subjectData: [
    {
      key: "domain_event_runtime.domain_events",
      tableName: "awcms_domain_events",
      ownerModuleKey: "domain_event_runtime",
      subjectColumns: [
        {
          column: "actor_tenant_user_id",
          references: "tenant_user",
          kind: "actor"
        },
        { column: "actor_profile_id", references: "profile", kind: "actor" }
      ],
      exportable: true,
      // A data-subject request does not delete or rewrite event rows: that
      // would rewrite history for consumers still reading them, and anonymising
      // the actor stamps is unnecessary once the identity itself is
      // anonymised. Events leave only through the retention purge (Issue
      // #1694), 120+ days after their deliveries settled.
      erasure: "severed_with_subject_row",
      actorRowColumns: [
        "event_type",
        "event_version",
        "aggregate_type",
        "aggregate_id",
        "producer_module"
      ],
      rationale:
        "The append-only record of what happened in the tenant, with this person named as the actor behind it. `payload` is the business event and can be about somebody else entirely, so it is held back while the fact of their action is not.",
      redactedColumns: ["payload"]
    },
    {
      key: "domain_event_runtime.domain_event_replays",
      tableName: "awcms_domain_event_replays",
      ownerModuleKey: "domain_event_runtime",
      subjectColumns: [
        { column: "requested_by", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Replays this person requested and the reason they gave. Re-delivering an event is an operational act with real effects, so who asked for one is worth answering for."
    },
    {
      key: "domain_event_runtime.domain_event_consumer_state",
      tableName: "awcms_domain_event_consumer_state",
      ownerModuleKey: "domain_event_runtime",
      subjectColumns: [
        { column: "paused_by", references: "tenant_user" },
        { column: "resumed_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Whether a consumer is paused, and who paused or resumed it. Pipeline state about a consumer; the person is the operator who intervened."
    },
    {
      key: "domain_event_runtime.domain_event_deliveries",
      tableName: "awcms_domain_event_deliveries",
      ownerModuleKey: "domain_event_runtime",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "One row per (event, consumer) attempt: status, retries, dead-letter reason. Delivery bookkeeping keyed by event rather than by person — the event itself answers above, and losing these rows would re-deliver or strand messages."
    },
    {
      key: "domain_event_runtime.domain_event_consumer_effects",
      tableName: "awcms_domain_event_consumer_effects",
      ownerModuleKey: "domain_event_runtime",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The idempotency record proving a consumer already applied an event. Three keys and a timestamp; removing a row too early would let the same effect be applied twice, so the age purge takes one only after 180 days and only when no delivery of that event to that consumer is left (Issue #1397)."
    },
    {
      key: IDEMPOTENCY_KEYS_LIFECYCLE_KEY,
      tableName: "awcms_idempotency_keys",
      ownerModuleKey: "domain_event_runtime",
      // `actor_key` is `user:<tenant_user_id>` (a prefixed TEXT value, not a
      // uuid column), so the planner's `equals` match cannot reach it. That is
      // stated rather than hidden: the rows are personal-data-bearing and
      // unreachable by subject, and the retention below is what bounds them.
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Issue #1034 / ADR-0145. Replay cache for high-risk mutations: scope, caller-chosen key, a keyed request hash, the response status and the response body. The only identity on a row is `actor_key`, a pseudonymous `user:<tenant_user_id>` (or `machine:`/`anonymous`), and the cached `response_body` can echo personal data from the mutation it replays. A subject request cannot be matched to a row by content (the key is chosen by the caller, the hash is an HMAC) and `actor_key` is a prefixed text value the uuid-equality planner does not read. Not erased on request because the row is the proof that a mutation already ran: deleting it would let a retry execute the mutation a second time. The exposure is bounded by time instead: the generic purge (`data-lifecycle:archive-purge`, default 30 days, `domain_event_runtime.idempotency_keys`) hard-deletes every row older than the window, and a held tenant is skipped. The data a response echoes is the subject's record in its own table, which has its own descriptor and is exported and erased there. `actor_key` and `response_body` are never part of an export. The subject-access export route stores its own report here, but never the rows of a payroll-boundary table (Issue #1018): those are kept as ids and a marker, and a replay re-reads them under a fresh permission check, so a person's earnings never sit in this table for the retention window.",
      redactedColumns: ["request_hash", "response_body"]
    },
    {
      key: "domain_event_runtime.domain_event_activity_daily",
      tableName: "awcms_domain_event_activity_daily",
      ownerModuleKey: "domain_event_runtime",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Daily event counts per type. An aggregate with no actor column, which is what survives when the events behind it are severed."
    }
  ],
  dataLifecycle: [
    {
      key: DOMAIN_EVENT_DELIVERIES_LIFECYCLE_KEY,
      tableName: "awcms_domain_event_deliveries",
      ownerModuleKey: "domain_event_runtime",
      scope: "tenant",
      cursorColumn: "updated_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      // Longer than the email queue's 90: a delivery receipt is what answers
      // "did consumer X ever see event Y", and that question is asked when a
      // downstream projection is found to disagree with its source — months
      // after the delivery.
      defaultRetentionDays: 120,
      partition: {
        eligible: true,
        granularity: "monthly",
        rationale:
          "One row per (event x consumer), so it grows as the product of event volume and consumer count — the fastest-growing table in this module. Monthly range partitions would turn each purge into a DROP PARTITION instead of a batched DELETE. Not automated here: declaring eligibility is a statement about the table, not a promise that partitioning exists."
      },
      archive: {
        archivable: false,
        rationale:
          "A settled delivery row records that a consumer was handed an event and said yes. The EVENT it refers to is retained separately and for longer, and the consumer's own effect ledger (awcms_domain_event_consumer_effects) records what it did. Archiving the receipt would preserve a third copy of a fact two other tables already hold."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Only `delivered`/`skipped` rows are eligible. `pending` is work; `dead_letter` is work waiting for an operator, and it is the row a replay is issued FROM. Nothing to anonymize — the row carries no subject identifier, only consumer name and error text."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "updated_at"],
          purpose:
            "awcms_domain_event_deliveries_retention_idx (sql/097) — PARTIAL, on `status IN ('delivered','skipped')`. The closest existing index is (tenant_id, status) with no time column, so on a table whose whole problem is accumulated `delivered` rows it would mean reading every one of them to find the old ones. Partial because the dispatcher's hot path is `status = 'pending'`, which has no reason to churn through this index."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. Restoring a backup older than the window revives settled delivery rows — harmless, since the dispatcher only claims `pending` and the unique identity index (tenant_id, event_id, consumer_name) still prevents a second ORIGINAL delivery for the same pair.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run domain-events:deliveries:purge",
        purgeFunctionRef:
          "src/modules/domain-event-runtime/application/delivery-retention-purge.ts#purgeSettledDeliveries",
        description:
          "Deletes `delivered`/`skipped` rows older than the cutoff in bounded batches, skipping any row a replay record or another delivery still references. Never touches `dead_letter`. Skips the whole step when a legal hold covers domain_event_runtime.deliveries."
      }
    },
    {
      key: IDEMPOTENCY_KEYS_LIFECYCLE_KEY,
      tableName: "awcms_idempotency_keys",
      ownerModuleKey: "domain_event_runtime",
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      // The floor is a week, not the 24 hours of the deploy-straddle guard, so
      // an operator who lowers the tenant window cannot get near the guard.
      retentionMinDays: 7,
      retentionMaxDays: 90,
      defaultRetentionDays: IDEMPOTENCY_KEYS_DEFAULT_RETENTION_DAYS,
      partition: {
        eligible: false,
        rationale:
          "One row per idempotent mutation, bounded by the retention window rather than by history. Rows are written on the request path and only ever deleted whole by age, so a batched DELETE on the (tenant_id, created_at) index is cheap. A partition would add planning cost to every idempotent write for no gain."
      },
      archive: {
        archivable: false,
        rationale:
          "A replay cache has no value after the window: the mutation it guards is recorded in its own table and in the audit trail. Archiving would also preserve cached response bodies that can echo personal data, which is exactly what the purge exists to stop keeping."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "The row is a cache entry, not a record, and nothing references it. Anonymizing would leave a key that can no longer be replayed to anyone while still costing an index entry; the response body may echo personal data, so hard deletion is the only deletion that actually removes it."
      },
      legalHold: {
        applicable: false,
        precedence: "not_applicable"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_idempotency_keys_tenant_created_idx (sql/009) - the (tenant, cursor) composite the generic purge engine filters and orders by. No migration of its own is needed for the index."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Safe to restore empty or stale. A restore missing this table only means a retry of a recent mutation is no longer recognised as a replay for the window; a restored backup older than the retention window brings back expired rows, which the next purge removes again.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        stateColumns: ["response_status"],
        reason:
          "A stored answer to a finished request. The shortest period is far longer than any retry."
      }
    },
    {
      key: DOMAIN_EVENTS_LIFECYCLE_KEY,
      tableName: "awcms_domain_events",
      ownerModuleKey: "domain_event_runtime",
      scope: "tenant",
      cursorColumn: "recorded_at",
      retentionClass: "system_event",
      // The floor is the database's (`sql/993`, 120 days) and cannot be lowered
      // by configuration: it is the delivery window, and an event is deleted
      // only once its deliveries are gone.
      retentionMinDays: 120,
      retentionMaxDays: 365,
      defaultRetentionDays: 120,
      partition: {
        eligible: true,
        granularity: "monthly",
        rationale:
          "Append-only and time-ordered by `recorded_at`, so monthly range partitions would turn the purge into DROP PARTITION. Not automated here: the purge is gated per row (no delivery may name the event, per-tenant legal hold), which a partition drop cannot express, and declaring eligibility is a statement about the table, not a promise that partitioning exists."
      },
      archive: {
        archivable: false,
        rationale:
          "An outbox event is transport state, not a system of record: the business fact it announces lives in its producer's own tables and audit trail. The consumers' effect ledger (awcms_domain_event_consumer_effects) records what each one did. Archiving the payload would preserve a copy of data of unknown personal-data content (the payload column is held, see deletion) for no reader."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "The row policy applies to the whole row; there is no per-column anonymisation. `payload` is HELD: it is a free jsonb column whose personal-data content has not been sampled, so no claim of PII-freedom is made, and no column is scrubbed ahead of the row. An event is SETTLED when every delivery is `delivered` or `skipped`, none is `dead_letter` or pending, and no replay names one. It is deleted only once its own deliveries were deleted (120 days after they settled) and was recorded more than 120 days ago, which keeps it at least 90 days past its last settle. Applies to every tenant, suspended or not."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "recorded_at"],
          purpose:
            "awcms_domain_events_tenant_recorded_idx (sql/009) - the (tenant, cursor) composite the purge filters and orders by. The per-event delivery check rides awcms_domain_event_deliveries_event_id_idx (sql/009)."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. Restoring a backup older than the window revives events whose deliveries were already purged: harmless, since the dispatcher claims delivery rows and none exists for them, and the next purge removes them again. Projections rebuilt from this table (reporting's event-activity summary, the omnichannel conversation projection) can only be rebuilt over the events that still exist.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run domain-events:events:purge",
        purgeFunctionRef:
          "src/modules/domain-event-runtime/application/event-retention-purge.ts#purgeSettledDomainEvents",
        description:
          "Deletes events recorded more than 120 days ago that no delivery row names, in bounded batches, for every tenant that has rows (no tenant-status filter), after `domain-events:deliveries:purge`. Never touches an event with a pending, dead-lettered or replayed delivery; keeps events of replicable types until every active sync node has pulled them. Skips a tenant whose legal hold covers domain_event_runtime.events. The database bounds the worker's DELETE to the same rule (`sql/993`)."
      }
    },
    {
      key: "domain_event_runtime.consumer_effects",
      tableName: "awcms_domain_event_consumer_effects",
      ownerModuleKey: "domain_event_runtime",
      scope: "tenant",
      cursorColumn: "applied_at",
      retentionClass: "system_event",
      retentionMinDays: 180,
      retentionMaxDays: 1825,
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "One row per (event, consumer); the 180-day window bounds it without partitioning."
      },
      archive: {
        archivable: false,
        rationale: "Idempotency markers: two ids and a name."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Owner decision of 31 December 2026 (Issue #1397): event run history is kept 180 days. A marker is what stops a second delivery from applying an effect twice, so it stays while a delivery of that event to that consumer still exists."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "applied_at"],
          purpose:
            "awcms_domain_event_consumer_effects_tenant_applied_idx (sql/1430), the age purge."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore. Restore it together with the deliveries.",
      executionMode: "generic",
      purgeableRows: {
        rows: "only",
        anyOf: [
          [
            {
              noRowIn: "awcms_domain_event_deliveries",
              match: {
                consumer_name: "consumer_name",
                event_id: "event_id"
              }
            }
          ]
        ],
        reason:
          "While a delivery exists (pending, dead-lettered or not yet purged) it can run again, and the marker stops a second effect."
      }
    },
    {
      key: "domain_event_runtime.activity_daily",
      tableName: "awcms_domain_event_activity_daily",
      ownerModuleKey: "domain_event_runtime",
      scope: "tenant",
      cursorColumn: "activity_date",
      cursorColumnType: "date",
      retentionClass: "analytics_telemetry",
      retentionMinDays: 30,
      retentionMaxDays: 3650,
      defaultRetentionDays: 730,
      partition: {
        eligible: false,
        rationale: "One row per tenant, day and event type."
      },
      archive: {
        archivable: false,
        rationale:
          "Daily counts derived from events; a day cursor cannot resume an archive."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Owner decision of 31 December 2026 (Issue #1397): daily rollups are kept 730 days."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "activity_date"],
          purpose:
            "awcms_domain_event_activity_daily_identity_key (sql/009) leads with these two columns."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore; no archive artifact exists.",
      executionMode: "generic",
      purgeableRows: { rows: "all", reason: "Daily counts without any state." }
    },
    archivedHistoryLifecycle({
      key: "domain_event_runtime.event_replays",
      tableName: "awcms_domain_event_replays",
      ownerModuleKey: "domain_event_runtime",
      cursorColumn: "created_at",
      retentionDays: 180,
      indexColumns: ["tenant_id", "created_at"],
      indexName: "awcms_domain_event_replays_tenant_created_idx (sql/1450).",
      what: "the append-only history of event replays",
      restrictionHolds: [{ column: "requested_by" }]
    })
  ],
  // Issue #1397: legacy tables whose row count does not follow time or traffic.
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_domain_event_consumer_state",
        reason:
          "sql/009: the primary key is (tenant_id, consumer_name), and application/consumer-state-directory.ts refuses a name that is not a registered consumer. An operator pause or resume upserts the row. Grows only with tenants and with consumers added in code; rows of a removed consumer stay."
      }
    ]
  }
});
