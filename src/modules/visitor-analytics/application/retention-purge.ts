/**
 * Visitor analytics retention purge (ported from awcms-micro epic
 * #617-#624), triggered by `POST /api/v1/analytics/retention/purge`
 * (on-demand) and `bun run analytics:purge` (scheduled worker, via
 * `purgeVisitorAnalyticsForAllTenants`).
 *
 * Legal hold enforcement (ADR-0037): `awcms_visit_events` is this module's
 * registered "delegated" adopter for `visitor_analytics.visit_events`
 * (`src/modules/visitor-analytics/module.ts`'s `dataLifecycle` descriptor) — the
 * `data_lifecycle` module's own engine never mutates this table, only reports a
 * dry-run snapshot, so THIS function is the real enforcement point. Before any
 * DELETE, this asks the caller-supplied `legalHoldGuard` (a `LegalHoldGuardPort`,
 * see `_shared/ports/legal-hold-guard-port.ts`) and, if a hold covers
 * `visitor_analytics.visit_events` — or, since Issue #1686, the sessions' own
 * `visitor_analytics.visitor_sessions` (a descriptor-scoped hold OR a tenant-wide
 * `descriptorKey: null` hold — `isDescriptorHeld` surfaces both), skips **every**
 * step and preserves all of this tenant's analytics data. This is deliberately
 * broader than awcms-micro (which gated only the events DELETE): steps 2-4
 * (session raw-detail clearing, session deletion, rollup deletion) also destroy
 * litigation-relevant data (IP / login snapshot, aggregates), and the session/
 * rollup tables are not separately registered descriptors, so gating them behind
 * the events hold is the safe, over-preserving default for a compliance control
 * — normal retention resumes once the hold is released. Not imported directly
 * from `data_lifecycle`'s `application`/`domain` code — that would create a
 * forbidden circular cross-module import (ADR-0011); the port is the documented
 * way around it, wired at the composition roots (the retention-purge route and
 * `scripts/visitor-analytics-purge.ts`).
 *
 * Five independent steps, in this order, each from the module's config
 * (`VisitorAnalyticsSettings`):
 *   1. `awcms_visit_events` older than `eventRetentionDays` — hard deleted.
 *   2. `awcms_visitor_sessions.ip_address`/`login_identifier_snapshot` (the
 *      two genuinely "raw detail" columns) idle for `rawDetailRetentionDays`
 *      — cleared in place, row kept (device/browser aggregate fields remain
 *      useful long after raw detail should be gone).
 *   3. `awcms_visitor_sessions` idle for `deleteAfterDays` (13 months = 395) —
 *      hard deleted, but only ones with no remaining `visit_events` row
 *      (`NOT EXISTS`): the collector's own write-throttle (30s) can leave
 *      `last_seen_at` trailing a session's newest event, so a purge landing
 *      inside that straddle window could otherwise hit the
 *      `visit_events.visitor_session_id` FK and abort the transaction. The
 *      `NOT EXISTS` guard makes the delete self-defending.
 *   4. `awcms_visitor_sessions` idle for `anonymizeAfterDays` (90, Issue #1686,
 *      owner decision K19) — ANONYMISED in one statement: the keyed hashes, the
 *      raw address, the login snapshot, the linked identity and the city/region
 *      are erased and `visitor_key_hash` (NOT NULL) becomes
 *      `anonymized:<uuid>`. Row kept: browser, device, area and country are what
 *      an anonymised row exists for. Runs AFTER step 3, so a row that is already
 *      due for deletion is deleted, not rewritten first.
 *   5. `awcms_visitor_daily_rollups` older than `rollupRetentionDays` — hard
 *      deleted. The rollups are what survives the anonymising and the deleting
 *      above; steps 3 and 4 never touch them.
 *
 * The session steps (2-4) read their cutoff from the DATABASE clock
 * (`now() - make_interval(days => n)`), not from the `now` this function is
 * handed: `sql/610`'s floors on `awcms_worker` compare `last_seen_at` with the
 * database's `now()`, and a cutoff taken from the application clock (millisecond
 * resolution, possibly skewed) could land a hair on the wrong side of a floor
 * that is evaluated on the database's. Steps 1 and 5 keep the `now` argument:
 * their tables are not the subject of #1686 and their callers pass it.
 *
 * ## A restricted person is skipped (Issue #2463, ADR-0203)
 *
 * While a request to restrict is `requested` or `applied`, steps 1-4 leave the
 * rows of that account: an event that names the account or belongs to a session
 * that names it, and a session that names the account or holds such an event.
 * The question is part of each statement, before its LIMIT: a restriction
 * applied between two passes is respected by the next one, a restricted person
 * takes no place in a batch, and when the question cannot be answered the
 * statement fails and the whole pass of that tenant rolls back.
 *
 * A restriction never delays an erasure the person asked for (ADR-0203 section
 * 6). A row the subject erasure already marked (`[erased]` in the server-computed
 * `visitor_key_hash` of a session or `ip_hash` of an event, which neither the
 * collector nor a visitor can write) passes these conditions and follows the
 * normal age passes.
 *
 * A row is tied to a person by `identity_id` only. A row without one (an
 * anonymous visit, and every row the public beacon writes today) is purged by
 * age, even if the same browser belongs to a restricted person: the keyed
 * hashes are not matched to anybody. The daily rollups are totals.
 *
 * The two windows of steps 3-4 are held to the descriptor's bounds by
 * `resolveSessionRetentionWindows` (domain), the same numbers `sql/610` enforces
 * on the worker role. A statement the worker's guard refuses (SQLSTATE 23514)
 * surfaces as a failure of the pass — never as a quiet zero.
 */
import type { VisitorAnalyticsSettings } from "../domain/visitor-analytics-settings";
import {
  VISITOR_ANALYTICS_DAILY_ROLLUPS_LIFECYCLE_KEY,
  VISITOR_ANALYTICS_VISIT_EVENTS_LIFECYCLE_KEY,
  VISITOR_ANALYTICS_VISITOR_SESSIONS_LIFECYCLE_KEY
} from "../module";
import {
  ANONYMIZED_VISITOR_KEY_PREFIX,
  resolveEventRetentionWindows,
  resolveSessionRetentionWindows
} from "../domain/session-retention-windows";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";

export type RetentionPurgeResult = {
  eventsDeleted: number;
  sessionsRawDetailCleared: number;
  /** Issue #1686 — sessions whose hashes, address and linked identity were erased this pass. */
  sessionsAnonymized: number;
  sessionsDeleted: number;
  rollupsDeleted: number;
  /**
   * Finding C2 — at least one of the four statements filled its batch, so there
   * is more to purge. The caller decides what to do with that: the scheduled
   * job loops in a FRESH transaction per pass; the on-demand endpoint returns
   * it, because an interactive request must not hold a purge of unknown size
   * open.
   */
  hasMore: boolean;
};

/**
 * Finding C2 — this was the only unbounded retention purge in the repo. Four
 * statements with no limit, each using `RETURNING id` purely to take a JS-side
 * `.length`, so a tenant with a year of unpurged analytics deleted every row in
 * ONE transaction: one lock set held for the duration, one WAL burst, and a
 * `statement_timeout` that turns the whole pass into a rollback rather than
 * partial progress.
 *
 * 5000 is the number every sibling already uses
 * (`AUDIT_EVENT_PURGE_BATCH_LIMIT`), and matching it matters more than the
 * value: a purge cadence that differs per table for no stated reason is a
 * cadence nobody can reason about.
 */
export const VISITOR_ANALYTICS_PURGE_BATCH_LIMIT = 5000;

export type PurgeVisitorAnalyticsOptions = {
  batchLimit?: number;
};

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

export async function purgeVisitorAnalyticsData(
  tx: Bun.SQL,
  tenantId: string,
  config: Pick<
    VisitorAnalyticsSettings,
    | "eventRetentionDays"
    | "rawDetailRetentionDays"
    | "sessionAnonymizeAfterDays"
    | "sessionRetentionDays"
    | "rollupRetentionDays"
  >,
  now: Date,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeVisitorAnalyticsOptions = {}
): Promise<RetentionPurgeResult> {
  const batchLimit = options.batchLimit ?? VISITOR_ANALYTICS_PURGE_BATCH_LIMIT;
  // Issue #1767: events and raw detail never outlive the anonymise window, and
  // an absurd value never reaches `make_interval`.
  const { eventRetentionDays, rawDetailRetentionDays } =
    resolveEventRetentionWindows(config);
  const eventCutoff = daysAgo(now, eventRetentionDays);
  const { anonymizeAfterDays, deleteAfterDays } =
    resolveSessionRetentionWindows(config);
  const rollupCutoff = daysAgo(now, config.rollupRetentionDays)
    .toISOString()
    .slice(0, 10);

  // A hold on ANY descriptor of this module preserves ALL of it: the events
  // (a hold on `visitor_analytics.visit_events`, the original coupling, ADR-0037),
  // the sessions (`visitor_analytics.visitor_sessions`, Issue #1686) and the
  // daily totals (`visitor_analytics.visitor_daily_rollups`, Issue #1397). A
  // tenant-wide hold (`descriptorKey: null`) is surfaced by both lookups.
  const visitEventsHeld = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    VISITOR_ANALYTICS_VISIT_EVENTS_LIFECYCLE_KEY
  );
  const visitorSessionsHeld = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    VISITOR_ANALYTICS_VISITOR_SESSIONS_LIFECYCLE_KEY
  );
  const dailyRollupsHeld = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    VISITOR_ANALYTICS_DAILY_ROLLUPS_LIFECYCLE_KEY
  );

  // A hold covering this module's data preserves ALL of it (see header): skip
  // every step, not just the events DELETE, so session PII and rollups survive
  // the hold too.
  if (visitEventsHeld || visitorSessionsHeld || dailyRollupsHeld) {
    return {
      eventsDeleted: 0,
      sessionsRawDetailCleared: 0,
      sessionsAnonymized: 0,
      sessionsDeleted: 0,
      rollupsDeleted: 0,
      // A hold is not "more to purge": looping would spin forever against a
      // control whose whole purpose is to stop the purge.
      hasMore: false
    };
  }

  // Every statement is `WHERE <pk> IN (SELECT … ORDER BY … LIMIT n)` — the shape
  // `audit-purge.ts` already established.
  //
  // What the ORDER BY buys, stated precisely: termination does NOT depend on it
  // (a DELETE removes what it took, so any bounded slice shrinks the set and the
  // loop ends regardless). It buys OLDEST-FIRST, which is worth having for two
  // reasons — the ordering matches the index the predicate already uses, and a
  // purge interrupted half way has removed the data furthest past retention
  // rather than an arbitrary slice of it. On a retention control, "which half
  // got deleted" is not a detail.
  //
  // `tenant_id` stays in the inner predicate even though FORCE RLS already
  // scopes the table: it keeps the index usable.
  const deletedEvents = await tx`
    DELETE FROM awcms_visit_events
    WHERE id IN (
      SELECT e.id FROM awcms_visit_events e
      WHERE e.tenant_id = ${tenantId} AND e.occurred_at < ${eventCutoff}
        -- Issue #2463: an erased event goes by age whoever it named. Otherwise it
        -- stays while the account of the event is restricted ...
        AND (e.ip_hash = '[erased]' OR (NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND i.id = e.identity_id
        )
        -- ... or the account of its session.
        AND NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          JOIN awcms_visitor_sessions s
            ON s.tenant_id = i.tenant_id AND s.identity_id = i.id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND s.id = e.visitor_session_id
            AND s.visitor_key_hash <> '[erased]'
        )))
      ORDER BY e.occurred_at ASC
      LIMIT ${batchLimit}
    )
    RETURNING id
  `;

  // The three session statements filter in SQL on exactly what they will change
  // (an age AND a "still has something to do" predicate) and order oldest first,
  // so a batch is never spent on rows that were already handled and every
  // eligible row is reached on a later pass, however many there are (Issue #1686,
  // brief-common lesson 13). Cutoffs are the database clock, see the header.
  const clearedSessions = await tx`
    UPDATE awcms_visitor_sessions
    SET ip_address = NULL, login_identifier_snapshot = NULL, updated_at = now()
    WHERE id IN (
      SELECT s.id FROM awcms_visitor_sessions s
      WHERE s.tenant_id = ${tenantId}
        AND s.last_seen_at < now() - make_interval(days => ${rawDetailRetentionDays})
        AND (s.ip_address IS NOT NULL OR s.login_identifier_snapshot IS NOT NULL)
        -- Issue #2463: an erased session goes by age whoever it named.
        AND (s.visitor_key_hash = '[erased]' OR (NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND i.id = s.identity_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          JOIN awcms_visit_events e
            ON e.tenant_id = i.tenant_id AND e.identity_id = i.id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND e.visitor_session_id = s.id
            AND e.ip_hash IS DISTINCT FROM '[erased]'
        )))
      ORDER BY s.last_seen_at ASC
      LIMIT ${batchLimit}
    )
    RETURNING id
  `;

  // The `NOT EXISTS` guard stays exactly where it was and is why this statement
  // is ordered by `last_seen_at` rather than deleted outright: a session whose
  // events have not been purged yet is skipped THIS pass and caught by a later
  // one, once step 1 has removed them.
  const deletedSessions = await tx`
    DELETE FROM awcms_visitor_sessions
    WHERE id IN (
      SELECT s.id FROM awcms_visitor_sessions s
      WHERE s.tenant_id = ${tenantId}
        AND s.last_seen_at < now() - make_interval(days => ${deleteAfterDays})
        AND NOT EXISTS (
          SELECT 1 FROM awcms_visit_events e
          WHERE e.visitor_session_id = s.id
        )
        -- Issue #2463
        AND (s.visitor_key_hash = '[erased]' OR NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND i.id = s.identity_id
        ))
      ORDER BY s.last_seen_at ASC
      LIMIT ${batchLimit}
    )
    RETURNING id
  `;

  // The whole row at once: `sql/610`'s worker guard refuses a partial rewrite,
  // a `visitor_key_hash` that is not EXACTLY `anonymized:` + a lowercase uuid
  // (the shape written below; a bare prefix would be a covert write channel),
  // any other column left non-NULL, and a row idle for under 90 days. The
  // partial index `awcms_visitor_sessions_anonymize_idx` carries the same
  // `NOT LIKE` predicate, so the planner can use it, and a row anonymised by an
  // earlier pass is not selected again.
  //
  // A subject's erasure (`subject-data-executor`) does NOT write this prefix: it
  // writes `[erased]` into `visitor_key_hash` and leaves `city`, `region` and
  // `identity_id` alone. Such a row therefore still matches the `NOT LIKE`
  // filter and is anonymised again here once it has been idle for 90 days. That
  // is harmless and wanted: the second pass clears the geography and the linked
  // identity the erasure left, and replaces the `[erased]` marker with the
  // sentinel.
  const anonymizedSessions = await tx`
    UPDATE awcms_visitor_sessions
    SET ip_address = NULL,
        ip_hash = NULL,
        user_agent_hash = NULL,
        login_identifier_snapshot = NULL,
        identity_id = NULL,
        city = NULL,
        region = NULL,
        visitor_key_hash = ${ANONYMIZED_VISITOR_KEY_PREFIX} || gen_random_uuid()::text,
        updated_at = now()
    WHERE id IN (
      SELECT s.id FROM awcms_visitor_sessions s
      WHERE s.tenant_id = ${tenantId}
        AND s.last_seen_at < now() - make_interval(days => ${anonymizeAfterDays})
        AND s.visitor_key_hash NOT LIKE 'anonymized:%'
        -- Issue #2463: an erased session goes by age whoever it named.
        AND (s.visitor_key_hash = '[erased]' OR (NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND i.id = s.identity_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          JOIN awcms_visit_events e
            ON e.tenant_id = i.tenant_id AND e.identity_id = i.id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND e.visitor_session_id = s.id
            AND e.ip_hash IS DISTINCT FROM '[erased]'
        )))
      ORDER BY s.last_seen_at ASC
      LIMIT ${batchLimit}
    )
    RETURNING id
  `;

  // `awcms_visitor_daily_rollups` is keyed on `(tenant_id, date, area)`, not a
  // surrogate id, so the bound is `ctid` — the one identifier every Postgres
  // row has. It is not stable across an UPDATE, which is exactly why it is
  // only ever used inside the single statement that selected it.
  const deletedRollups = await tx`
    DELETE FROM awcms_visitor_daily_rollups
    WHERE ctid IN (
      SELECT ctid FROM awcms_visitor_daily_rollups
      WHERE tenant_id = ${tenantId} AND date < ${rollupCutoff}
      ORDER BY date ASC
      LIMIT ${batchLimit}
    )
    RETURNING tenant_id
  `;

  return {
    eventsDeleted: deletedEvents.length,
    sessionsRawDetailCleared: clearedSessions.length,
    sessionsAnonymized: anonymizedSessions.length,
    sessionsDeleted: deletedSessions.length,
    rollupsDeleted: deletedRollups.length,
    // Any statement that filled its batch means there is more behind it.
    hasMore:
      deletedEvents.length === batchLimit ||
      clearedSessions.length === batchLimit ||
      anonymizedSessions.length === batchLimit ||
      deletedSessions.length === batchLimit ||
      deletedRollups.length === batchLimit
  };
}
