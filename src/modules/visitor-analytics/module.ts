import { defineModule } from "../_shared/module-contract";
import {
  SESSION_RETENTION_MAX_DAYS,
  SESSION_RETENTION_MIN_DAYS
} from "./domain/session-retention-windows";

/**
 * Single source of truth for this module's `dataLifecycle` descriptor key,
 * shared with `application/retention-purge.ts` (ADR-0037) so the actual purge
 * function and the registry entry a legal hold is created against can never
 * drift apart: a hold created against this key must be checked by
 * `purgeVisitorAnalyticsData` using this SAME literal.
 */
export const VISITOR_ANALYTICS_VISIT_EVENTS_LIFECYCLE_KEY =
  "visitor_analytics.visit_events";

/**
 * The second descriptor of this module (Issue #1686). Same reasoning as the key
 * above: `purgeVisitorAnalyticsData` checks a legal hold against THIS literal, so
 * a hold created against the registry entry is the one the purge honours.
 */
export const VISITOR_ANALYTICS_VISITOR_SESSIONS_LIFECYCLE_KEY =
  "visitor_analytics.visitor_sessions";

/**
 * The third descriptor (Issue #1397): the daily totals. A hold on this key stops
 * the purge like a hold on the two above.
 */
export const VISITOR_ANALYTICS_DAILY_ROLLUPS_LIFECYCLE_KEY =
  "visitor_analytics.visitor_daily_rollups";

/**
 * `visitor_analytics` — privacy-first human visitor statistics, ported from
 * awcms-micro (epic #617-#624) as a standalone, additive module. Ships: the
 * tenant-scoped session/event/rollup schema (migrations 049 permissions, 050
 * schema, 051 session-lookup index), the identity/UA/bot classification +
 * path-sanitization + salted-hashing domain helpers, the additive PUBLIC
 * visit-ingest endpoint (`POST /api/v1/analytics/collect`), the authenticated
 * `/api/v1/analytics/*` read API (ABAC-guarded), the on-demand retention
 * purge endpoint (`POST /api/v1/analytics/retention/purge`), the scheduled
 * rollup + retention-purge jobs (`bun run analytics:rollup` /
 * `analytics:purge`), and the `/admin/analytics` dashboard.
 *
 * `type: "system"` (mirrors awcms-micro, NOT `"domain"`): human visitor
 * telemetry is platform/observability infrastructure every tenant shares the
 * mechanism of (same reasoning as `reporting`/`logging`), not a tenant-facing
 * business feature. Higher volume and different retention/privacy needs than
 * `reporting`/`logging` is exactly why it is its own module.
 *
 * PORT ADAPTATIONS (documented, not silent):
 *  - COLLECTION IS A PUBLIC INGEST ENDPOINT, NOT MIDDLEWARE. awcms-micro
 *    collected via `src/middleware.ts` (observing every request). This base
 *    keeps `src/middleware.ts` UNTOUCHED (login/Turnstile/CSP guarantees
 *    unchanged) and exposes the same collector logic via an additive public
 *    beacon endpoint that resolves the tenant from the request's `tenantCode`
 *    (the RLS-free `awcms_tenants` table, ADR-0009 — same as the existing
 *    `/blog/{tenantCode}` public routes, so NO SECURITY DEFINER is needed).
 *    The beacon is anonymous-only: `identity_id`/`login_identifier_snapshot`
 *    are always null.
 *  - data_lifecycle COUPLING RE-WIRED (ADR-0037). The `data_lifecycle` module
 *    was ported to this base, so the `dataLifecycle` descriptor
 *    (`visitor_analytics.visit_events`, delegated) and the `LegalHoldGuardPort`
 *    gate are RE-ADDED. An active hold covering `visitor_analytics.visit_events`
 *    (descriptor-scoped OR tenant-wide) blocks the ENTIRE purge — events AND
 *    steps 2-4 (session raw-detail clearing, session deletion, rollup deletion).
 *    This is deliberately broader than awcms-micro (which gated only the events
 *    DELETE): steps 2-4 also destroy litigation-relevant data (IP/login
 *    snapshot, aggregates), so over-preserving under a hold is the safe default
 *    for a compliance control (`application/retention-purge.ts`).
 *  - NEWS PORTAL PRESET WIRING DEFERRED. awcms-micro's
 *    `news_portal_full_online_r2` preset enables this module. This base's
 *    `news_portal` was ported without that wiring and is NOT modified here
 *    (this module ships standalone).
 *  - NO `reporting` LIFECYCLE DEPENDENCY. awcms-micro lists `reporting` in
 *    `dependencies`, but `dependencies` governs enable/disable LIFECYCLE
 *    ORDERING only (see `_shared/module-contract.ts`) and neither micro nor
 *    this base consumes any `reporting` capability, port, table, or projection
 *    from `visitor_analytics` (no `capabilities.consumes` entry, no import).
 *    `reporting` is a conceptual PEER (both `type: "system"` observability),
 *    not a runtime prerequisite — visitor telemetry has its own schema and
 *    rollup and functions with `reporting` disabled. Declaring the edge would
 *    force `reporting` to stay enabled for no functional reason and wrongly
 *    make it a non-leaf. Dropped here (kept `tenant_admin`/`identity_access`/
 *    `logging`, which ARE used for tenant context, ABAC, and audit).
 */
export const visitorAnalyticsModule = defineModule({
  key: "visitor_analytics",
  name: "Visitor Analytics",
  version: "0.1.0",
  status: "active",
  description:
    "Privacy-first human visitor statistics for admin and public routes, in both online and offline/LAN configurations (ported from awcms-micro epic #617-#624). VISITOR_ANALYTICS_ENABLED=false by default — a fresh install collects nothing until an operator opts in; raw IP, raw user-agent, and geolocation collection are each independently disabled unless explicitly enabled (see domain/visitor-analytics-config.ts). Visitor identifiers (visitor-key cookie, IP, user-agent) are stored only as salted HMAC-SHA256 hashes, never raw, unless the operator explicitly opts into raw collection. Ships the tenant-scoped awcms_visitor_sessions/awcms_visit_events/awcms_visitor_daily_rollups schema (migrations 049/050/051, RLS FORCE), the additive PUBLIC visit-ingest endpoint POST /api/v1/analytics/collect (anonymous beacon, resolves tenant from tenantCode, src/middleware.ts untouched), the authenticated ABAC-guarded read API (GET /api/v1/analytics/summary|realtime|sessions|events|pages|devices|locations|security|settings, PATCH .../settings), the high-risk POST /api/v1/analytics/retention/purge (Idempotency-Key + critical audit), the scheduled rollup and retention-purge jobs (bun run analytics:rollup / analytics:purge), and the /admin/analytics dashboard. The visit_events retention purge is gated by an active data_lifecycle legal hold (ADR-0037): the dataLifecycle descriptor and LegalHoldGuardPort coupling, dropped at the original port because data_lifecycle did not exist here yet, are now RE-WIRED. The awcms-micro news_portal preset that enables this module there has no counterpart here and will not get one by porting: news_portal was merged into blog_content (ADR-0044) and the port path itself is closed (ADR-0055 §1). Enabling this module stays an explicit operator opt-in via VISITOR_ANALYTICS_ENABLED.",
  // `data_lifecycle` + `module_management` added by Issue #257, when the
  // boundary gate reached `src/pages` for the first time. Both were already
  // imported by this module's own routes and neither was declared:
  // `/api/v1/analytics/retention/purge` runs behind the legal-hold guard
  // (non-bypassable — the purge must not proceed with the lifecycle engine
  // off), and `/api/v1/analytics/settings` reads and validates through the
  // module-settings service.
  //
  // The header below argues carefully about why `reporting` is NOT a
  // dependency. That argument stands; it was just made by a descriptor with two
  // dependencies it had not written down.
  dependencies: [
    "tenant_admin",
    "identity_access",
    "logging",
    "data_lifecycle",
    "module_management"
  ],
  type: "system",
  api: {
    openApiPath: "openapi/modules/visitor-analytics.openapi.yaml",
    basePath: "/api/v1/analytics"
  },
  navigation: [
    {
      labelKey: "admin.layout.nav_visitor_analytics",
      path: "/admin/analytics",
      order: 70,
      requiredPermission: "visitor_analytics.dashboard.read"
    }
  ],
  permissions: [
    {
      activityCode: "dashboard",
      action: "read",
      description: "Read the visitor analytics dashboard"
    },
    {
      activityCode: "realtime",
      action: "read",
      description: "Read real-time/online visitor counts"
    },
    {
      activityCode: "sessions",
      action: "read",
      description: "Read visitor session records"
    },
    {
      activityCode: "events",
      action: "read",
      description: "Read visitor page-view/event records"
    },
    {
      activityCode: "raw_detail",
      action: "read",
      description:
        "Read raw visitor detail (IP address, user-agent) separate from aggregate dashboard access"
    },
    {
      activityCode: "settings",
      action: "read",
      description: "Read visitor analytics module settings"
    },
    {
      activityCode: "settings",
      action: "update",
      description: "Update visitor analytics module settings"
    },
    {
      activityCode: "retention",
      action: "purge",
      description: "Purge visitor analytics data past its retention window"
    }
  ],
  settings: {
    schemaVersion: 1,
    // No non-secret operational default preferences yet — collection
    // behaviour is env-driven (VISITOR_ANALYTICS_*), not per-tenant settings.
    // The settings endpoints exist to reuse Module Management's generic
    // per-tenant settings storage under this module's own permission gate.
    defaults: {}
  },
  jobs: [
    {
      command: "bun run analytics:rollup",
      schedule: {
        mode: "cron",
        expression: "15 0 * * *",
        backlog: "bounded"
      },
      purpose:
        "Recompute the previous day's awcms_visitor_daily_rollups from raw awcms_visit_events, per active tenant. Idempotent (full UPSERT recompute).",
      recommendedSchedule: "daily (shortly after UTC midnight)",
      environmentNotes:
        "Runs as the least-privilege awcms_worker role when WORKER_DATABASE_URL is set; pure PostgreSQL, no external provider.",
      safeInOfflineLan: true
    },
    {
      command: "bun run analytics:purge",
      schedule: {
        mode: "cron",
        expression: "45 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete/clear/anonymise visitor analytics data past its retention windows (events, session raw detail, session anonymisation at 90 days, session deletion at 13 months, rollups), for every tenant (active, suspended or inactive).",
      recommendedSchedule: "daily",
      environmentNotes:
        "Runs as the least-privilege awcms_worker role when WORKER_DATABASE_URL is set; pure PostgreSQL, no external provider. Destructive — use --dry-run first.",
      safeInOfflineLan: true
    }
  ],
  // ADR-0037 (data_lifecycle) — registered as a "delegated" adopter:
  // data_lifecycle's dry-run planner may READ awcms_visit_events for backlog
  // visibility, but real purge stays owned by `purgeVisitorAnalyticsData`
  // (`bun run analytics:purge`, and `POST /api/v1/analytics/retention/purge`),
  // which now consults a LegalHoldGuardPort before step 1's DELETE.
  /**
   * ADR-0094 wave 2 (Issue #557).
   *
   * Analytics is where "we only keep hashes" stops being true on close reading:
   * a visitor session also stores `ip_address`, a city, and a SNAPSHOT of the
   * login identifier. Those are not severed by anonymising the identity row,
   * which is why these two answer `anonymize` and not the stamp answer their
   * neighbours give.
   */
  subjectData: [
    {
      key: "visitor_analytics.visitor_sessions",
      tableName: "awcms_visitor_sessions",
      ownerModuleKey: "visitor_analytics",
      subjectColumns: [
        { column: "identity_id", references: "identity", kind: "subject" }
      ],
      exportable: true,
      erasure: "anonymize",
      rationale:
        "Where this person browsed from and on what: approximate location, device and browser, and the address they were signed in as at the time. `login_identifier_snapshot` is a copy of their email that outlives any change to the identity, so erasure has to reach in and clear it rather than rely on severance.",
      redactedColumns: [
        "ip_address",
        "ip_hash",
        "visitor_key_hash",
        "user_agent_hash"
      ],
      // The rationale above says `login_identifier_snapshot` is "a copy of
      // their email that outlives any change to the identity, so erasure has to
      // reach in and clear it" — and until ADR-0108 nothing cleared it, because
      // the only list available was the export-exclusion one and the snapshot
      // is the subject's own data. `ip_address` is an `inet`, which no sentinel
      // fits; it is nullable, so the erasure NULLs it instead of reporting it
      // skipped and leaving the address in place.
      anonymizedColumns: [
        "ip_address",
        "ip_hash",
        "visitor_key_hash",
        "user_agent_hash",
        "login_identifier_snapshot"
      ]
    },
    {
      key: "visitor_analytics.visit_events",
      tableName: "awcms_visit_events",
      ownerModuleKey: "visitor_analytics",
      subjectColumns: [
        { column: "identity_id", references: "identity", kind: "subject" }
      ],
      exportable: true,
      erasure: "anonymize",
      rationale:
        "Every page this person requested while signed in, with the referrer domain and coarse geography. The most detailed behavioural record the platform keeps about anyone, and therefore the one a subject-access request most obviously covers.",
      redactedColumns: ["ip_hash", "user_agent_hash", "geo"],
      // `geo` is `jsonb` — emptied rather than sentinel-written, and until
      // ADR-0108 it was neither: coarse geography survived the erasure of the
      // person it described, reported only in a `skippedColumns` list nobody
      // reads.
      anonymizedColumns: ["ip_hash", "user_agent_hash", "geo"]
    },
    {
      key: "visitor_analytics.visitor_daily_rollups",
      tableName: "awcms_visitor_daily_rollups",
      ownerModuleKey: "visitor_analytics",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Daily counts per tenant and area — unique visitors, pageviews, top paths and browsers. Aggregated past the point where any row is about a person, and deliberately kept: the totals are what survive when the events behind them are anonymised, and recomputing them from erased events is impossible. Kept 730 days (Issue #1397)."
    }
  ],
  dataLifecycle: [
    {
      key: VISITOR_ANALYTICS_VISIT_EVENTS_LIFECYCLE_KEY,
      tableName: "awcms_visit_events",
      ownerModuleKey: "visitor_analytics",
      scope: "tenant",
      cursorColumn: "occurred_at",
      retentionClass: "analytics_telemetry",
      retentionMinDays: 7,
      retentionMaxDays: 730,
      defaultRetentionDays: 90,
      partition: {
        eligible: true,
        granularity: "daily",
        rationale:
          "One row per page-view/API call — by far the highest insert rate of any table this module registers. A strong daily range-partition candidate given the short (90d default) retention window, not automated by this port (destructive migration of an existing table is out of scope) — tracked as partitioning runbook guidance."
      },
      archive: {
        archivable: false,
        rationale:
          "Current reality: purgeVisitorAnalyticsData performs straight DELETE/UPDATE-to-null operations with no archive step (privacy-first design — raw/near-raw visitor detail is deliberately NOT retained longer than necessary, so archiving it would work against the module's own privacy posture)."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Matches purgeVisitorAnalyticsData's eventsDeleted step exactly (a straight DELETE) — the sessions' own anonymise and delete stages belong to the separate visitor_analytics.visitor_sessions descriptor (Issue #1686)."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "occurred_at"],
          purpose:
            "awcms_visit_events_tenant_occurred_idx (migration 050) — the same index purgeVisitorAnalyticsData's own age-based DELETE already relies on."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists (archive.archivable is false above) — by design, given the privacy-first retention posture.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run analytics:purge",
        purgeFunctionRef:
          "src/modules/visitor-analytics/application/retention-purge.ts#purgeVisitorAnalyticsData",
        description:
          "Deletes/clears five categories of visitor analytics data past their respective retention cutoffs (events, session raw detail, session anonymisation, session deletion, rollups) — the same function both the scheduled job and the on-demand POST /api/v1/analytics/retention/purge endpoint call. An active legal hold covering visitor_analytics.visit_events or visitor_analytics.visitor_sessions (descriptor-scoped or tenant-wide) skips the ENTIRE purge, preserving all analytics data (LegalHoldGuardPort, ADR-0037)."
      }
    },
    {
      // Issue #1686, owner decision K19 (6 Dec 2026), class "Telemetri": anonymise
      // the hashes and the address after 90 days, delete the row after 13
      // months, keep the rollups. This replaces the ledger entry
      // (`TABLES_PREDATING_THE_RULE`) for `awcms_visitor_sessions`.
      key: VISITOR_ANALYTICS_VISITOR_SESSIONS_LIFECYCLE_KEY,
      tableName: "awcms_visitor_sessions",
      ownerModuleKey: "visitor_analytics",
      scope: "tenant",
      cursorColumn: "last_seen_at",
      retentionClass: "analytics_telemetry",
      // The DELETE stage. `retentionMinDays` is not a suggestion: it is the
      // floor `sql/610` enforces on `awcms_worker` (a RESTRICTIVE DELETE policy
      // on `last_seen_at`), and it equals the default, so a tenant may only keep
      // MORE than the owner's 13 months. Lowering it needs a migration.
      retentionMinDays: SESSION_RETENTION_MIN_DAYS,
      retentionMaxDays: SESSION_RETENTION_MAX_DAYS,
      defaultRetentionDays: SESSION_RETENTION_MIN_DAYS,
      partition: {
        eligible: false,
        rationale:
          "One row per visitor per area per online window, not per request, so far lower volume than awcms_visit_events; the rows are anonymised at 90 days and deleted at 395. The (tenant, last_seen_at) indexes keep the bounded age-based passes cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "Privacy-first telemetry whose identifying columns are erased at 90 days: an archive would preserve exactly what the anonymisation removes. What survives the 13 months is the daily rollup, which is not deleted by this descriptor."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Two stages by the same job, both age-based on last_seen_at. After 90 days of inactivity the row is ANONYMISED in place (keyed hashes, raw address, login snapshot, linked identity and city/region erased; visitor_key_hash is NOT NULL so it becomes 'anonymized:' plus a per-row uuid); after 13 months (395 days) it is hard deleted, but only once no awcms_visit_events row references it. This field names the final stage, the one the dry-run counts. awcms_visitor_daily_rollups is never touched by either stage."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "last_seen_at"],
          purpose:
            "awcms_visitor_sessions_tenant_last_seen_idx (sql/050) for the delete pass, and awcms_visitor_sessions_anonymize_idx (sql/610, partial: rows not yet anonymised) for the anonymise pass."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists (archive.archivable is false). A backup taken before the 90-day mark still holds the un-anonymised hashes for as long as that backup is kept: backup retention is the operator's own control, and is not a statement this descriptor can make.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run analytics:purge",
        purgeFunctionRef:
          "src/modules/visitor-analytics/application/retention-purge.ts#purgeVisitorAnalyticsData",
        description:
          "The same function and job as visitor_analytics.visit_events: step 3 deletes sessions idle for 395 days (those with no remaining event) and step 4 then anonymises sessions idle for 90 days (windows resolved and clamped by domain/session-retention-windows.ts). An active legal hold covering this descriptor, or visitor_analytics.visit_events, or the whole tenant, skips the entire purge (LegalHoldGuardPort, ADR-0037). On the scheduled path awcms_worker is additionally bound by sql/610 (column-level UPDATE, a value guard trigger, a RESTRICTIVE DELETE floor), pinned by security:readiness."
      }
    },
    {
      // Issue #1397, owner decision of 31 December 2026: daily rollups are kept
      // 730 days. `analytics:purge` already deletes them; this records it.
      key: VISITOR_ANALYTICS_DAILY_ROLLUPS_LIFECYCLE_KEY,
      tableName: "awcms_visitor_daily_rollups",
      ownerModuleKey: "visitor_analytics",
      scope: "tenant",
      cursorColumn: "date",
      cursorColumnType: "date",
      retentionClass: "analytics_telemetry",
      retentionMinDays: 7,
      retentionMaxDays: 3650,
      defaultRetentionDays: 730,
      partition: {
        eligible: false,
        rationale: "One row per tenant, day and area."
      },
      archive: {
        archivable: false,
        rationale: "Daily totals derived from visit events."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "The rollup step of purgeVisitorAnalyticsData. VISITOR_ANALYTICS_ROLLUP_RETENTION_DAYS sets the window of a deployment; the default is 730."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "date", "area"],
          purpose: "The primary key (migration 050) leads with tenant and day."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup and restore. A rollup cannot be recomputed once its events are purged.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run analytics:purge",
        purgeFunctionRef:
          "src/modules/visitor-analytics/application/retention-purge.ts#purgeVisitorAnalyticsData",
        description:
          "Deletes rollups older than the rollup window. A legal hold on any descriptor of this module, or on the tenant, skips the whole purge (LegalHoldGuardPort, ADR-0037)."
      }
    }
  ]
});
