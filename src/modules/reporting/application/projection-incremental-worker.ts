/**
 * Generic bounded cursor-scan engine (Issue #753). This is the ONLY
 * mechanism that ever reads a `cursor_table`-strategy projection's (or ANY
 * projection's rebuild) source table(s) — same "SELECT (bounded) -> apply
 * -> advance cursor, all in ONE transaction" shape `data_lifecycle`'s
 * `archive-purge-job.ts` already proved correct (crash-safe, resumable,
 * never double-applies a row on retry because the cursor only advances
 * AFTER the same transaction that applied the batch commits).
 *
 * Table/column identifiers come from CODE-DECLARED descriptors
 * (`ProjectionCursorStream`, never tenant/request input) but are still
 * validated against a strict allow-list pattern here — same defense-in-
 * depth `assertSafeIdentifier` already establishes in `data-lifecycle/
 * application/archive-purge-job.ts` — before being interpolated into a
 * dynamic `tx.unsafe(...)` query (the ONLY way to parameterize a table
 * name at all; every VALUE, including `matchValue`, is still a real bound
 * parameter, never string-concatenated).
 *
 * MUTUAL EXCLUSION WITH REBUILD (Issue #753 critical requirement —
 * idempotent rebuild must never double-count): before touching a (tenant,
 * projection)'s cursor/metric rows, `runCursorStreamPass` takes that
 * (tenant, projection)'s `pg_advisory_xact_lock` (`projection-lock.ts`)
 * and THEN checks `findRunningRebuild` — both INSIDE the same transaction
 * that goes on to read the cursor and apply the deltas — and SKIPS
 * entirely if a rebuild currently owns this projection. This is
 * deliberately simple (skip, don't try to interleave) — a rebuild
 * re-derives the projection's ENTIRE state from a full re-scan of the
 * authoritative source table, so any row written to that table during the
 * rebuild window is guaranteed to already be included in the rebuild's own
 * scan by the time it reaches that row; letting the steady-state path ALSO
 * apply the same row concurrently would double-count it. The same lock +
 * guard is applied by the rebuild engine itself (`projection-rebuild.ts`)
 * and by the event-driven consumer handler
 * (`event-activity-projection.ts`) for the one `domain_event` strategy
 * projection, for the identical reason.
 *
 * Issue #151 (bug fix): this guard used to live in `runIncrementalUpdateForTenant`
 * and open a `withTenant` transaction of its OWN, separate from the one
 * each pass then opened — a textbook TOCTOU. A rebuild triggered in that
 * window reset the cursor to NULL and the metrics to 0 AFTER the guard
 * said "no rebuild is running", so the incremental pass re-scanned the
 * source table from the beginning and the rebuild's own passes did too —
 * both applying the same delta to the same metric row (they serialize on
 * that row lock and therefore SUM). See `projection-lock.ts`'s header for
 * why the lock, and not merely relocating the check, is what actually
 * closes this (READ COMMITTED re-snapshots per STATEMENT, so a check and
 * an act in one transaction are still not atomic with respect to a
 * concurrently committing writer).
 *
 * KNOWN LIMITATION (cursor ties, inherited from `data_lifecycle`'s own
 * documented limitation — see `archive-purge-job.ts`'s header): resume is
 * `cursorColumn >= cursor + 1ms`. If more rows share the EXACT SAME
 * cursor value (or land within that same 1ms window) than fit in one
 * `batchLimit`-sized page, the ones past the page cutoff are excluded
 * from the NEXT pass too (the `+1ms` pad that correctly stops a
 * boundary row from being re-counted also — unavoidably, with a plain
 * timestamp cursor and no `(cursorValue, id)` tie-breaking — excludes a
 * genuinely different row sharing that same narrow window). Real
 * `awcms_abac_decision_logs`/`identities`/`sync_nodes` writes are
 * ordinary, separately-committed statements spread over real wall-clock
 * time, so this is a narrow edge case in production; it is NOT narrow
 * for a test that seeds many rows inside one transaction (`now()` is
 * STABLE for the whole transaction in Postgres) — such a test MUST
 * assign each row a distinct, explicit `created_at` rather than relying
 * on the column's own `DEFAULT now()` (`tests/reporting-projection-
 * rebuild-lock.test.ts`'s `seedSourceRows` does exactly this).
 *
 * NARROWED (Issue #944): a page no longer ends inside a millisecond --
 * `limit + 1` rows are read, and when the extra (lookahead) row shares the page's
 * last millisecond `trimIncompleteTail` drops the page's rows of that millisecond,
 * so they are read whole by the next pass. A source that writes
 * several rows in one transaction (booking's history: `created` + `held`) is
 * therefore safe at a page boundary. What remains is a FULL page whose rows all
 * share ONE millisecond with the lookahead.
 */
import {
  computeRuleDelta,
  ruleColumns
} from "../domain/projection-metric-delta";
import {
  applyCursorBoundarySafetyMargin,
  CURSOR_BOUNDARY_SAFETY_MARGIN_MS,
  resolveProjectionLagSeconds,
  trimIncompleteTail
} from "../domain/cursor-boundary";
import type {
  ProjectionCursorMetricRule,
  ProjectionCursorStream,
  ProjectionDescriptor
} from "../../_shared/module-contract";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { toPersistedErrorText } from "../../_shared/redaction";
import {
  fetchActiveTenants,
  runBoundedBatches
} from "../../../lib/jobs/batching";
import { getStreamCursor, upsertStreamCursor } from "./projection-cursor-store";
import { lockProjectionForWrite } from "./projection-lock";
import { applyMetricDeltas, type MetricDelta } from "./projection-metric-store";
import {
  recordProjectionFailure,
  recordProjectionSuccess
} from "./projection-state-store";
import { findRunningRebuild } from "./rebuild-run-store";

import { assertNotPayrollTable } from "../../_shared/payroll-data-boundary";

const TABLE_NAME_PATTERN = /^awcms_[a-z][a-z0-9_]*$/;
const COLUMN_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

function assertSafeIdentifier(name: string, kind: "table" | "column"): string {
  const pattern = kind === "table" ? TABLE_NAME_PATTERN : COLUMN_NAME_PATTERN;

  if (!pattern.test(name)) {
    throw new Error(
      `reporting projection engine: refusing to build SQL from an unsafe ${kind} identifier: ${JSON.stringify(name)}.`
    );
  }

  // Issue #978 (PS-18): defence in depth behind the registry gate — an engine
  // must not read a payroll table even if a descriptor bypassed validation.
  if (kind === "table") {
    assertNotPayrollTable(name, "reporting projection engine");
  }

  return name;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function computeMetricDeltas(
  batchRows: readonly Record<string, unknown>[],
  metrics: readonly ProjectionCursorMetricRule[]
): MetricDelta[] {
  return metrics.map((rule) => ({
    metricKey: rule.metricKey,
    delta: computeRuleDelta(batchRows, rule)
  }));
}

export type CursorStreamPassResult = {
  count: number;
  /** `true` when this pass found a rebuild owning the projection and applied nothing at all (Issue #151) — surfaced so `runIncrementalUpdateForTenant` can report the skip instead of it looking like "caught up, zero rows left". */
  skippedRebuildInProgress: boolean;
};

/**
 * One bounded pass over a single stream: take the (tenant, projection)
 * lock, verify no rebuild owns this projection, SELECT the next
 * `batchLimit` rows strictly after the stored cursor, compute per-metric
 * deltas, apply them, and advance the cursor — all in ONE transaction
 * (pure DB operation, no external I/O, ADR-0006-compliant
 * single-transaction shape). Returns `{ count: 0 }` once the stream has
 * caught up to the current backlog.
 *
 * The lock + rebuild check are the FIRST things this transaction does
 * (Issue #151) — every statement after them is protected against a
 * concurrently committing `triggerOrResumeRebuild`, which cannot even
 * begin its reset until this transaction commits or rolls back. See
 * `projection-lock.ts`.
 */
export async function runCursorStreamPass(
  sql: Bun.SQL,
  tenantId: string,
  projectionKey: string,
  stream: ProjectionCursorStream,
  batchLimit: number
): Promise<CursorStreamPassResult> {
  const tableName = assertSafeIdentifier(stream.tableName, "table");
  const tenantColumn = assertSafeIdentifier(
    stream.tenantColumn ?? "tenant_id",
    "column"
  );
  const cursorColumn = assertSafeIdentifier(stream.cursorColumn, "column");

  const matchColumns = ruleColumns(stream.metrics).map((column) =>
    assertSafeIdentifier(column, "column")
  );
  const selectColumns = Array.from(new Set([cursorColumn, ...matchColumns]));

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await lockProjectionForWrite(tx, tenantId, projectionKey);

      if (await findRunningRebuild(tx, tenantId, projectionKey)) {
        return { count: 0, skippedRebuildInProgress: true };
      }

      const cursor = await getStreamCursor(
        tx,
        tenantId,
        projectionKey,
        stream.streamKey
      );
      const resumeAfterBound = cursor
        ? applyCursorBoundarySafetyMargin(cursor)
        : null;

      // Finding C4 — the UPPER bound. `now()` is transaction start, so a row
      // written by a long transaction carries a timestamp from before it
      // committed and can land BEHIND a cursor that has already moved past it,
      // never to be selected again. `cursorColumn <= now() - lag` means the
      // cursor only reaches a timestamp once every writer that took less than
      // `lag` has committed. See `cursor-boundary.ts` for the exact guarantee
      // this buys and the residue it leaves.
      //
      // `now()` is SQL's, not the app's: comparing a database timestamp against
      // a JS clock would make the bound depend on app/DB clock skew, and skew in
      // the wrong direction is silently no bound at all.
      const lagSeconds = resolveProjectionLagSeconds();
      const fetched = (
        resumeAfterBound
          ? await tx.unsafe(
              `SELECT ${selectColumns.join(", ")} FROM ${tableName}
               WHERE ${tenantColumn} = $1 AND ${cursorColumn} >= $2
                 AND ${cursorColumn} <= now() - make_interval(secs => $3)
               ORDER BY ${cursorColumn} ASC LIMIT $4`,
              [tenantId, resumeAfterBound, lagSeconds, batchLimit + 1]
            )
          : await tx.unsafe(
              `SELECT ${selectColumns.join(", ")} FROM ${tableName}
               WHERE ${tenantColumn} = $1
                 AND ${cursorColumn} <= now() - make_interval(secs => $2)
               ORDER BY ${cursorColumn} ASC LIMIT $3`,
              [tenantId, lagSeconds, batchLimit + 1]
            )
      ) as Record<string, unknown>[];

      if (fetched.length === 0) {
        return { count: 0, skippedRebuildInProgress: false };
      }

      // Never end a page inside a millisecond (Issue #944): the next pass resumes
      // at `cursor + 1ms` and would skip the rest of that millisecond. The
      // `limit + 1`th row is a lookahead, never processed.
      const rows = trimIncompleteTail(fetched, cursorColumn, batchLimit);

      const deltas = computeMetricDeltas(rows, stream.metrics);
      await applyMetricDeltas(tx, tenantId, projectionKey, deltas);

      const newCursorValue = toDate(rows[rows.length - 1]![cursorColumn]);
      await upsertStreamCursor(
        tx,
        tenantId,
        projectionKey,
        stream.streamKey,
        newCursorValue
      );

      return { count: rows.length, skippedRebuildInProgress: false };
    },
    { workClass: "maintenance" }
  );
}

export type IncrementalUpdateOutcome = {
  projectionKey: string;
  tenantId: string;
  skippedRebuildInProgress: boolean;
  rowsProcessed: number;
  failed: boolean;
};

/**
 * Runs every stream of a `cursor_table`-strategy descriptor's steady-state
 * `source` to completion (or `maxPasses`) for ONE tenant, then records
 * success/failure to `projection-state-store.ts` exactly once for this
 * (tenant, descriptor) — the granularity the freshness signal needs to
 * correctly reflect "this tenant's update silently failed" without
 * affecting any other tenant's status (Issue #753 critical requirement).
 */
export async function runIncrementalUpdateForTenant(
  sql: Bun.SQL,
  descriptor: ProjectionDescriptor,
  tenantId: string,
  maxPasses?: number
): Promise<IncrementalUpdateOutcome> {
  if (descriptor.source.strategy !== "cursor_table") {
    throw new Error(
      `runIncrementalUpdateForTenant: descriptor "${descriptor.key}" is not a "cursor_table" strategy projection.`
    );
  }

  let rowsProcessed = 0;
  let skippedRebuildInProgress = false;

  try {
    for (const stream of descriptor.source.streams) {
      const outcome = await runBoundedBatches(
        () =>
          runCursorStreamPass(
            sql,
            tenantId,
            descriptor.key,
            stream,
            descriptor.batchLimit
          ),
        { maxPasses }
      );
      rowsProcessed += outcome.totalCount;

      // Issue #151 — the rebuild check now lives inside each pass's own
      // transaction (see this file's header), so "a rebuild owns this
      // projection" surfaces as a pass RESULT rather than something this
      // function could have established up front. A skip reported by ANY
      // pass means this tenant/descriptor did no work at all: bail out of
      // the remaining streams immediately (they would each take the lock
      // only to reach the same conclusion) and report the skip.
      if (outcome.passes.some((pass) => pass.skippedRebuildInProgress)) {
        skippedRebuildInProgress = true;
        break;
      }
    }

    if (skippedRebuildInProgress) {
      // Deliberately NOT `recordProjectionSuccess`: nothing was applied, so
      // advancing `last_success_at` here would make the freshness read path
      // report `"current"` for a projection this worker never actually
      // updated. A rebuild-in-progress is already visible to operators via
      // `findRunningRebuild`/`projection-directory.ts`.
      return {
        projectionKey: descriptor.key,
        tenantId,
        skippedRebuildInProgress: true,
        rowsProcessed: 0,
        failed: false
      };
    }

    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => recordProjectionSuccess(tx, tenantId, descriptor.key),
      { workClass: "maintenance" }
    );

    return {
      projectionKey: descriptor.key,
      tenantId,
      skippedRebuildInProgress: false,
      rowsProcessed,
      failed: false
    };
  } catch (error) {
    // tx-swallow-ok: The handle here is a pooled client, not a transaction
    // (each statement autocommits), so a caught failure leaves nothing
    // aborted.
    const message = toPersistedErrorText(error);

    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => recordProjectionFailure(tx, tenantId, descriptor.key, message),
      { workClass: "maintenance" }
    );

    return {
      projectionKey: descriptor.key,
      tenantId,
      skippedRebuildInProgress: false,
      rowsProcessed,
      failed: true
    };
  }
}

/** Runs `runIncrementalUpdateForTenant` for every `active` tenant, for every registered `cursor_table`-strategy descriptor — the body of `bun run reporting:projections:refresh` (`scripts/reporting-projections-refresh.ts`). One tenant's thrown error is caught and recorded per-tenant (above); it never stops the loop for other tenants or other descriptors. */
export async function runIncrementalUpdateForAllTenants(
  sql: Bun.SQL,
  descriptors: readonly ProjectionDescriptor[]
): Promise<IncrementalUpdateOutcome[]> {
  const cursorTableDescriptors = descriptors.filter(
    (descriptor) => descriptor.source.strategy === "cursor_table"
  );
  const tenants = await fetchActiveTenants(sql);
  const outcomes: IncrementalUpdateOutcome[] = [];

  for (const tenant of tenants) {
    for (const descriptor of cursorTableDescriptors) {
      outcomes.push(
        await runIncrementalUpdateForTenant(sql, descriptor, tenant.id)
      );
    }
  }

  return outcomes;
}

export { CURSOR_BOUNDARY_SAFETY_MARGIN_MS };
