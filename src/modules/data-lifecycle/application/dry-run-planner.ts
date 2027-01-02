/**
 * Dry-run lifecycle planning (ported from awcms-micro Issue #745, ADR-0037).
 * Generic, READ-ONLY across any registered `HighVolumeTableDescriptor` — the
 * acceptance criterion "dry-run performs no mutation and reports deterministic
 * categorized counts" is enforced by construction here: every statement in this
 * file is a `SELECT count(*)`, never an `INSERT`/`UPDATE`/`DELETE`.
 *
 * Legal hold is checked BEFORE anything else that could report a row purgeable —
 * this is the literal enforcement point for "legal hold overrides ordinary
 * retention/purge and cannot be silently bypassed by tenant policy" (critical
 * requirement): no `retentionDaysOverride`, no archive-policy branch, and no
 * caller-supplied option can route around the `if (evaluation.held)` early
 * return below.
 *
 * Table/column identifiers (`tableName`/`tenantColumn`/`cursorColumn`) come ONLY
 * from a `HighVolumeTableDescriptor` already validated by
 * `domain/lifecycle-registry.ts` (never raw request input) — `tx.unsafe` is used
 * with a runtime allowlist re-check on every identifier (defense in depth beyond
 * the type system), real values always bound via `$1`/`$2`/... placeholders,
 * never string-concatenated.
 */
import type { HighVolumeTableDescriptor } from "../../_shared/module-contract";
import {
  evaluateLegalHoldForDescriptor,
  type LegalHoldRecord
} from "../domain/legal-hold";
import {
  applyCursorBoundarySafetyMargin,
  cursorBoundSql
} from "../domain/cursor-boundary";
import {
  COUNT_FUNCTION_PATTERN,
  DELEGATED_COUNT_FUNCTIONS
} from "../domain/known-unreadable-delegated";
import { purgeCandidates } from "../domain/purgeable-rows";
import { findArchivedThroughCursor } from "./manifest-store";
import {
  countDefinerEligible,
  countDefinerHeld,
  countDefinerLinked
} from "./definer-purge";
import { releasedForeignAccounts } from "./restriction-hold-accounts";

function clampRetentionDays(
  descriptor: HighVolumeTableDescriptor,
  override?: number
): number {
  if (override === undefined) {
    return descriptor.defaultRetentionDays;
  }

  return Math.min(
    Math.max(override, descriptor.retentionMinDays),
    descriptor.retentionMaxDays
  );
}

export type LifecycleDryRunResult = {
  descriptorKey: string;
  cutoffAt: Date;
  eligibleCount: number;
  heldCount: number;
  archivedCount: number;
  purgeableCount: number;
  blockedCount: number;
  matchedHoldIds: string[];
  /**
   * Of `eligibleCount`, the rows of a linked table that the purge deletes with
   * the rows of the descriptor (a `definer` descriptor that declares it).
   */
  linkedCount?: number;
};

/**
 * Plans ONE descriptor for ONE tenant. `activeHolds` must already be fetched for
 * this exact tenant (`legal-hold-service.ts`'s
 * `fetchActiveLegalHoldsForPlanning`) — callers evaluating many descriptors in
 * one run fetch holds ONCE and pass the same array to every call, rather than
 * re-querying per descriptor.
 */
export async function planLifecycleDryRun(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  activeHolds: readonly LegalHoldRecord[],
  now: Date,
  retentionDaysOverride?: number
): Promise<LifecycleDryRunResult> {
  if (descriptor.scope !== "tenant") {
    throw new Error(
      `planLifecycleDryRun only supports scope: "tenant" descriptors today (got "${descriptor.scope}" for "${descriptor.key}") — see module README's Limitations section.`
    );
  }

  const retentionDays = clampRetentionDays(descriptor, retentionDaysOverride);
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);

  // Only a function may read these rows: it counts them, what it keeps of them
  // and how many belong to a linked table.
  if (descriptor.executionMode === "definer") {
    const eligible = await countDefinerEligible(
      tx,
      descriptor,
      tenantId,
      cutoff
    );
    const kept = await countDefinerHeld(tx, descriptor, tenantId, cutoff);
    const linked = await countDefinerLinked(tx, descriptor, tenantId, cutoff);
    const hold = evaluateLegalHoldForDescriptor(activeHolds, descriptor.key);
    const held = hold.held ? eligible : kept;

    return {
      descriptorKey: descriptor.key,
      cutoffAt: cutoff,
      eligibleCount: eligible,
      heldCount: held,
      archivedCount: 0,
      purgeableCount: eligible - held,
      blockedCount: 0,
      matchedHoldIds: hold.held ? hold.matchedHoldIds : [],
      ...(linked === undefined ? {} : { linkedCount: linked })
    };
  }

  // Read-only, so no retention lock (see `legal-hold-service.ts`).
  const released = await releasedForeignAccounts(
    tx,
    descriptor,
    tenantId,
    cutoff,
    { lock: false }
  );
  const { table, cursorColumn, where, held, archivedColumn, params } =
    purgeCandidates(descriptor, tenantId, cutoff, released);

  const evaluation = evaluateLegalHoldForDescriptor(
    activeHolds,
    descriptor.key
  );

  const countFunction =
    descriptor.executionMode === "delegated"
      ? DELEGATED_COUNT_FUNCTIONS[descriptor.tableName]
      : undefined;
  let eligibleCount: number;

  if (countFunction !== undefined) {
    // Issue #1042: the worker may not SELECT this module's tables, so the
    // eligible count comes from the owner's count-only SECURITY DEFINER
    // function (sql/303). It returns one integer; held/purgeable/blocked are
    // derived below exactly as for any other descriptor.
    if (!COUNT_FUNCTION_PATTERN.test(countFunction)) {
      throw new Error(
        `planLifecycleDryRun: refusing to call an unsafe count function name: ${JSON.stringify(countFunction)}.`
      );
    }

    if (descriptor.archive.archivable) {
      throw new Error(
        `planLifecycleDryRun: "${descriptor.key}" is archivable, but the count function only reports the eligible backlog; it cannot compute the archived boundary.`
      );
    }

    const rows = (await tx.unsafe(
      `SELECT ${countFunction}($1, $2, $3) AS count`,
      [table, tenantId, cutoff]
    )) as { count: number }[];
    eligibleCount = rows[0]?.count ?? 0;
  } else {
    const eligibleRows = (await tx.unsafe(
      `SELECT count(*)::int AS count FROM ${table} AS r WHERE ${where}`,
      params
    )) as { count: number }[];
    eligibleCount = eligibleRows[0]?.count ?? 0;
  }

  // Rows held by a processing restriction (Issue #1397): eligible by age, and
  // reported as held.
  let restrictedCount = 0;

  if (held !== null) {
    const heldRows = (await tx.unsafe(
      `SELECT count(*)::int AS count FROM ${table} AS r WHERE ${held}`,
      params
    )) as { count: number }[];
    restrictedCount = heldRows[0]?.count ?? 0;
    eligibleCount += restrictedCount;
  }

  if (evaluation.held) {
    return {
      descriptorKey: descriptor.key,
      cutoffAt: cutoff,
      eligibleCount,
      heldCount: eligibleCount,
      archivedCount: 0,
      purgeableCount: 0,
      blockedCount: 0,
      matchedHoldIds: evaluation.matchedHoldIds
    };
  }

  if (!descriptor.archive.archivable) {
    // No archive step required for this descriptor — every eligible row is
    // immediately purgeable, nothing is "blocked" waiting on an archive pass.
    return {
      descriptorKey: descriptor.key,
      cutoffAt: cutoff,
      eligibleCount,
      heldCount: restrictedCount,
      archivedCount: 0,
      purgeableCount: eligibleCount - restrictedCount,
      blockedCount: 0,
      matchedHoldIds: []
    };
  }

  if (archivedColumn) {
    // Marked rows only, the same condition as the real purge pass (Issue #2463).
    const marked = (await tx.unsafe(
      `SELECT count(*)::int AS count FROM ${table} AS r WHERE ${where} AND r.${archivedColumn} IS NOT NULL`,
      params
    )) as { count: number }[];
    const markedCount = marked[0]?.count ?? 0;

    return {
      descriptorKey: descriptor.key,
      cutoffAt: cutoff,
      eligibleCount,
      heldCount: restrictedCount,
      archivedCount: markedCount,
      purgeableCount: markedCount,
      blockedCount: eligibleCount - restrictedCount - markedCount,
      matchedHoldIds: []
    };
  }

  const archivedThrough = await findArchivedThroughCursor(
    tx,
    tenantId,
    descriptor.key
  );

  if (!archivedThrough) {
    // Archivable, but nothing has ever been archived yet for this (tenant,
    // descriptor) — every eligible row is "blocked" on an archive pass before it
    // can be purged.
    return {
      descriptorKey: descriptor.key,
      cutoffAt: cutoff,
      eligibleCount,
      heldCount: restrictedCount,
      archivedCount: 0,
      purgeableCount: 0,
      blockedCount: eligibleCount - restrictedCount,
      matchedHoldIds: []
    };
  }

  // `applyCursorBoundarySafetyMargin`: MUST match the padding
  // `archive-purge-job.ts`'s `runGenericPurgePass` applies to the exact same
  // `archivedThrough` boundary before its real DELETE — otherwise this
  // informational `archivedCount`/`purgeableCount` can disagree with what the
  // real purge pass actually deletes at exactly the boundary row.
  const archivedThroughBound = applyCursorBoundarySafetyMargin(archivedThrough);

  const archivedRows = (await tx.unsafe(
    `SELECT count(*)::int AS count FROM ${table} AS r WHERE ${where} AND r.${cursorColumn} <= ${cursorBoundSql(descriptor.cursorColumnType, params.length + 1)}`,
    [...params, archivedThroughBound]
  )) as { count: number }[];
  const archivedCount = archivedRows[0]?.count ?? 0;

  return {
    descriptorKey: descriptor.key,
    cutoffAt: cutoff,
    eligibleCount,
    heldCount: restrictedCount,
    archivedCount,
    purgeableCount: archivedCount,
    blockedCount: eligibleCount - restrictedCount - archivedCount,
    matchedHoldIds: []
  };
}

export type LifecycleDryRunOutcome =
  | { descriptorKey: string; ok: true; result: LifecycleDryRunResult }
  | { descriptorKey: string; ok: false; errorMessage: string };

/**
 * Plans EVERY tenant-scoped descriptor in `descriptors` for one tenant, catching
 * each descriptor's failure individually (surfaced as `ok: false`) rather than
 * letting one broken/unreachable table abort the whole registry-wide plan — the
 * "error" bucket the multi-descriptor dry-run counts refer to. Global-scope
 * descriptors are skipped (not planned, not reported as an error) — see this
 * module's README Limitations section.
 */
export async function planLifecycleDryRunForAllDescriptors(
  tx: Bun.TransactionSQL,
  descriptors: readonly HighVolumeTableDescriptor[],
  tenantId: string,
  activeHolds: readonly LegalHoldRecord[],
  now: Date
): Promise<LifecycleDryRunOutcome[]> {
  const outcomes: LifecycleDryRunOutcome[] = [];

  for (const descriptor of descriptors) {
    if (descriptor.scope !== "tenant") {
      continue;
    }

    try {
      // A savepoint per descriptor: a broken or unreachable table fails ITS
      // statement only. Without it the failure aborts the transaction, every
      // descriptor after it reports "current transaction is aborted", and the
      // commit throws on Bun >= 1.4.3 (Issue #1099).
      const result = await tx.savepoint((sp) =>
        planLifecycleDryRun(sp, descriptor, tenantId, activeHolds, now)
      );
      outcomes.push({ descriptorKey: descriptor.key, ok: true, result });
    } catch (error) {
      outcomes.push({
        descriptorKey: descriptor.key,
        ok: false,
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return outcomes;
}
