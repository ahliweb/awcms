/**
 * Bounded archive/purge engine (ported from awcms-micro Issue #745, ADR-0037).
 * Built ENTIRELY on top of the shared worker runner (`src/lib/jobs/*`) — this
 * file adds no new locking/batching/retry-classification mechanism of its own,
 * only orchestrates `runBoundedBatches` over this module's own descriptors (NOT
 * `iterateTenantsInBatches` — that helper bounds ONE resource per tenant; one
 * tenant pass here spans MULTIPLE descriptors, so the outer tenant loop and
 * per-descriptor `runBoundedBatches` calls are composed directly instead).
 * `scripts/data-lifecycle-archive-purge.ts` wraps `runDataLifecycleArchivePurge`
 * with `runJob` (advisory lock, timeout, SIGTERM/SIGINT-aware cancellation, JSON
 * telemetry) exactly the way `scripts/audit-log-purge.ts` already does.
 *
 * Three execution modes per descriptor (`HighVolumeTableDescriptor.executionMode`,
 * `_shared/module-contract.ts`):
 * - `"delegated"` — READ-ONLY: a dry-run snapshot is computed and recorded to
 *   `awcms_data_lifecycle_runs` for backlog visibility, but this engine NEVER
 *   mutates the table. Real purge stays owned by the adopter's own job (e.g.
 *   `bun run logs:audit:purge`).
 * - `"generic"` — this engine performs the real, bounded archive (if
 *   `archive.archivable`) then purge, using ONLY metadata the owning module
 *   declared in its own descriptor (table/tenant/cursor column names, batch
 *   limit, and which old rows may go: `purgeableRows`, Issue #2434) — never
 *   touching a table without that contract (ADR-0013 §6).
 * - `"definer"` — purge only, through the two SECURITY DEFINER functions the
 *   descriptor names (`definer-purge.ts`): `awcms_worker` holds no right on the
 *   table itself. A `global` one runs once per run, outside the tenant loop, and
 *   records no run row (that table is per tenant); a log line reports it.
 *
 * Legal hold is re-checked at the START of every batch pass (fresh
 * `fetchActiveLegalHoldsForSweep` per pass) — a hold created mid-backlog
 * takes effect on the very next pass, not just the next scheduled invocation.
 *
 * Only `deletion.mode === "hard_delete"` is executed by this engine today — a
 * descriptor declaring `executionMode: "generic"` with a different deletion mode
 * is a configuration error this engine refuses (reported as a per-descriptor
 * error, never silently mis-executed); see module README §Limitations.
 *
 * KNOWN LIMITATION (cursor ties at a batch boundary): resume is "cursor >=
 * lastProcessedValue + 1ms" and purge is "cursor <= archivedThrough + 1ms" (see
 * `runGenericArchivePass`/`runGenericPurgePass`). If more rows share one cursor
 * value (or fall inside the same 1ms window) than fit in one `batchLimit`-sized
 * page, the rows past the page are skipped by the archive resume, and the purge
 * upper bound then covers them anyway: they can be PURGED WITHOUT AN ARCHIVE
 * (Issue #1276 audit; this header used to claim otherwise, which was wrong).
 * `timestamptz` has microsecond resolution, so this needs many rows genuinely
 * sharing one millisecond, which no registered descriptor's real write pattern
 * produces today. A `date` cursor makes that the NORMAL case (every row of a
 * day ties), so the registry gate refuses `cursorColumnType: "date"` together
 * with `archive.archivable: true` (a date cursor is purge-only), and this file
 * throws if such a descriptor reaches it. The real fix is a composite
 * (cursorValue, id) tie-breaking cursor.
 *
 * MARK PER ROW (`archive.archivedColumn`, Issue #2463): such a table is not
 * resumed by a point in time. The archive pass picks the rows that may go and
 * have no mark, and marks them by primary key in the transaction that records
 * the manifest; the purge deletes marked rows only. A row that may not go yet (a
 * restricted person, ADR-0203) is skipped by itself, holds nothing back and is
 * archived by the first run after it may go. A failure between the artifact and
 * the mark leaves the row unmarked: it is written again, never purged unwritten.
 * The limitation above and the margin below do not apply to such a table.
 *
 * CONFIRMED BUG, FIXED (millisecond/microsecond round-trip): a cursor value read
 * back from Postgres as a JS `Date` (`toDate()` below) loses everything below 1
 * millisecond — `timestamptz` itself is microsecond-resolution. This silently
 * under-purged by exactly one row per archive/purge cycle in practice.
 * `runGenericPurgePass` now pads the archived-through upper bound by
 * `CURSOR_BOUNDARY_SAFETY_MARGIN_MS` (1ms) — guaranteed `>=` the true value of
 * the boundary row (max possible truncation is 999 microseconds), at the cost of
 * a narrower, much rarer edge case: a genuinely different, not-yet-archived row
 * landing within that same 1ms window would also be purged early. The
 * constant/helper lives in `domain/cursor-boundary.ts` —
 * `application/dry-run-planner.ts`'s informational `archivedCount`/
 * `purgeableCount` query must apply the SAME margin, so both files import one
 * shared source instead of each re-deriving it.
 *
 * TOCTOU fix: `activeHolds` is re-fetched at the START of EVERY batch pass
 * (inside the `runBoundedBatches` callback for both archive and purge), so a
 * hold created between passes takes effect on the very next pass, not just the
 * next invocation.
 *
 * Issue #1938 closes the remaining window inside a pass: the fresh read is
 * `fetchActiveLegalHoldsForSweep`, which takes the tenant's SHARED retention
 * lock first, and the purge pass's DELETE runs in that same transaction, so
 * `createLegalHold` (EXCLUSIVE form) cannot commit a hold between the read and
 * the DELETE. The dry-run snapshot of delegated descriptors stays lock-free
 * (`fetchActiveLegalHoldsForPlanning`): it mutates nothing.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import {
  fetchRetentionTenants,
  runBoundedBatches,
  type TenantRow
} from "../../../lib/jobs/batching";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { listModules } from "../../index";
import type { HighVolumeTableDescriptor } from "../../_shared/module-contract";
import { collectHighVolumeTableDescriptors } from "../domain/lifecycle-registry";
import {
  evaluateLegalHoldForDescriptor,
  type LegalHoldRecord
} from "../domain/legal-hold";
import {
  applyCursorBoundarySafetyMargin,
  cursorBoundSql
} from "../domain/cursor-boundary";
import {
  assertSafeIdentifier,
  purgeCandidates
} from "../domain/purgeable-rows";
import { DATA_LIFECYCLE_MODULE_KEY } from "../domain/data-lifecycle-permissions";
import type { ArchivePort } from "../domain/archive-port";
import {
  KNOWN_UNREADABLE_DELEGATED_TABLES,
  PAYROLL_NOT_COUNTED_DELEGATED_TABLES
} from "../domain/known-unreadable-delegated";
import { planLifecycleDryRun } from "./dry-run-planner";
import { releasedForeignAccounts } from "./restriction-hold-accounts";
import {
  fetchActiveLegalHoldsForPlanning,
  fetchActiveLegalHoldsForSweep
} from "./legal-hold-service";
import { getCursor, upsertCursor } from "./cursor-store";
import {
  countDefinerEligible,
  countDefinerLinked,
  purgeDefinerBatch
} from "./definer-purge";
import {
  findArchivedThroughCursor,
  insertArchiveManifest,
  markArchiveManifestStatus
} from "./manifest-store";
import { recordLifecycleRun } from "./run-record-store";

export const DATA_LIFECYCLE_ARCHIVE_SCHEMA_VERSION = "1";

/**
 * A generic-engine table with no primary key. A named class so that
 * `lifecycleFailureCode` records a stable, data-free code (the class name)
 * instead of the generic `Error`.
 */
export class MissingPrimaryKeyError extends Error {
  constructor(table: string) {
    super(
      `data-lifecycle archive/purge: table "${table}" has no primary key; the generic engine cannot purge it in bounded batches. Refusing to execute.`
    );
    this.name = "MissingPrimaryKeyError";
  }
}

/**
 * The artifact did not read back as it was written. Nothing is marked, so
 * nothing of the batch is purged. A named class for `lifecycleFailureCode`.
 */
export class ArchiveVerificationError extends Error {
  constructor(descriptorKey: string) {
    super(
      `data-lifecycle archive: the artifact of descriptor "${descriptorKey}" did not pass verification. Refusing to mark or purge.`
    );
    this.name = "ArchiveVerificationError";
  }
}

/**
 * Primary-key columns per table, resolved once per process from the catalog.
 * Keyed by the (already pattern-validated) table name; a table without a key
 * is NEVER cached so a later migration that adds one is picked up.
 */
const primaryKeyColumnsCache = new Map<string, readonly string[]>();

/** Test seam: forget resolved keys (tests drop and recreate fixture tables). */
export function clearPrimaryKeyColumnsCache(): void {
  primaryKeyColumnsCache.clear();
}

/**
 * The primary-key columns of `tableName`, in key order, each already validated
 * against the column-identifier pattern. Throws a clear error for a table that
 * has no primary key: the bounded `DELETE ... WHERE (pk) IN (SELECT pk ...
 * LIMIT n)` has nothing to address a row by, and a guessed `id` column used to
 * fail with an opaque "column does not exist" at purge time.
 */
export async function resolvePrimaryKeyColumns(
  tx: Bun.SQL,
  tableName: string
): Promise<readonly string[]> {
  const table = assertSafeIdentifier(tableName, "table");
  const cached = primaryKeyColumnsCache.get(table);

  if (cached) {
    return cached;
  }

  const rows = (await tx.unsafe(
    `SELECT a.attname AS column_name
       FROM pg_index i
       JOIN pg_attribute a
         ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE i.indrelid = to_regclass($1) AND i.indisprimary
        AND array_position(i.indkey::int2[], a.attnum) < i.indnkeyatts
      ORDER BY array_position(i.indkey::int2[], a.attnum)`,
    [table]
  )) as { column_name: string }[];

  if (rows.length === 0) {
    throw new MissingPrimaryKeyError(table);
  }

  const columns = rows.map((row) =>
    assertSafeIdentifier(row.column_name, "column")
  );

  primaryKeyColumnsCache.set(table, columns);

  return columns;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function computeCutoff(descriptor: HighVolumeTableDescriptor, now: Date): Date {
  return new Date(
    now.getTime() - descriptor.defaultRetentionDays * 24 * 60 * 60 * 1000
  );
}

/**
 * Mark exactly the rows that were just written to the archive, by primary key
 * (`archive.archivedColumn`, Issue #2463). Returns how many were marked. A row
 * that could not be marked stays unmarked and therefore is never purged.
 */
async function markArchivedRows(
  tx: Bun.SQL,
  table: string,
  tenantColumn: string,
  archivedColumn: string,
  tenantId: string,
  rows: readonly Record<string, unknown>[]
): Promise<number> {
  const columns = await resolvePrimaryKeyColumns(tx, table);
  const values: unknown[] = [tenantId];
  const keys = rows
    .map(
      (row) =>
        `(${columns.map((column) => `$${values.push(row[column])}`).join(", ")})`
    )
    .join(", ");
  const marked = (await tx.unsafe(
    `UPDATE ${table} AS r SET ${archivedColumn} = now()
     WHERE r.${tenantColumn} = $1 AND r.${archivedColumn} IS NULL
       AND (${columns.map((column) => `r."${column}"`).join(", ")}) IN (${keys})
     RETURNING 1`,
    values
  )) as unknown[];

  return marked.length;
}

/**
 * One bounded archive pass: SELECT (in a tenant transaction) -> write and read
 * back (OUTSIDE any DB transaction, ADR-0006-style provider boundary) -> record
 * manifest + advance cursor (in a new tenant transaction). Returns
 * `{ count: 0 }` once nothing is left to archive (or the descriptor is held).
 * Throws when the artifact does not verify (Issue #1397).
 *
 * TOCTOU fix: holds are re-fetched FRESH inside this pass's own transaction,
 * every time this function is called — `runBoundedBatches` calls it once per
 * pass, so a hold created between two passes of the SAME invocation now stops
 * the very next pass, not just the next scheduled invocation.
 */
export async function runGenericArchivePass(
  sql: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  archivePort: ArchivePort,
  correlationId: string
): Promise<{ count: number }> {
  if (descriptor.cursorColumnType === "date" && descriptor.archive.archivable) {
    throw new Error(
      `data-lifecycle archive/purge: descriptor "${descriptor.key}" has a date cursor and is archivable; rows sharing a day cannot be resumed safely (purge without archive). Refusing to execute.`
    );
  }

  // Without the released accounts: only the names and the cursor are read here.
  const { table, cursorColumn, archivedColumn } = purgeCandidates(
    descriptor,
    tenantId,
    cutoff
  );

  const selection = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const freshHolds = await fetchActiveLegalHoldsForSweep(tx, tenantId);
      if (evaluateLegalHoldForDescriptor(freshHolds, descriptor.key).held) {
        return { rows: [], resumeAfter: null, held: true as const };
      }

      // A row of a restricted person is not copied either (Issue #1397). The
      // retention lock taken above keeps a new restriction of this tenant out
      // until this transaction ends.
      const { where, archiveBarrier, params } = purgeCandidates(
        descriptor,
        tenantId,
        cutoff,
        await releasedForeignAccounts(tx, descriptor, tenantId, cutoff, {
          lock: true
        })
      );

      // A table with a mark per row is never resumed by a point in time: a
      // skipped row lies before it.
      const resumeAfter = archivedColumn
        ? null
        : ((await getCursor(tx, tenantId, descriptor.key, "archive"))
            ?.cursorValue ?? null);
      // CURSOR_BOUNDARY_SAFETY_MARGIN_MS applied to the LOWER bound too (mirrors
      // the purge upper-bound fix above, same root cause): the stored
      // `resumeAfter` was itself written from a JS `Date` on a PREVIOUS pass, so
      // it is truncated DOWN from the true value of the row that produced it.
      // Comparing the un-padded value with a plain `>` let that exact same
      // boundary row satisfy `cursor > resumeAfter` AGAIN on every subsequent
      // pass (its real value is always >= the truncated one).
      const resumeAfterBound = resumeAfter
        ? applyCursorBoundarySafetyMargin(resumeAfter)
        : null;

      const values = [...params];
      const unmarked = archivedColumn ? ` AND r.${archivedColumn} IS NULL` : "";
      const resume = resumeAfterBound
        ? ` AND r.${cursorColumn} >= ${cursorBoundSql(descriptor.cursorColumnType, values.push(resumeAfterBound))}`
        : "";
      const rows = (await tx.unsafe(
        `SELECT r.* FROM ${table} AS r WHERE ${where}${archiveBarrier}${unmarked}${resume} ORDER BY r.${cursorColumn} ASC LIMIT $${values.push(descriptor.batchLimit)}`,
        values
      )) as Record<string, unknown>[];

      return { rows, resumeAfter, held: false as const };
    },
    { workClass: "maintenance" }
  );

  if (selection.held) {
    return { count: 0 };
  }

  if (selection.rows.length === 0) {
    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) =>
        upsertCursor(tx, tenantId, descriptor.key, "archive", {
          cursorValue: selection.resumeAfter,
          status: "completed"
        }),
      { workClass: "maintenance" }
    );
    return { count: 0 };
  }

  const newCursorValue = toDate(
    selection.rows[selection.rows.length - 1]![descriptor.cursorColumn]
  );
  // For a marked table the range is only what this artifact holds.
  const rangeStart = archivedColumn
    ? toDate(selection.rows[0]![descriptor.cursorColumn])
    : selection.resumeAfter;

  const writeResult = await archivePort.write({
    descriptorKey: descriptor.key,
    tenantId,
    format: descriptor.archive.format ?? "jsonl",
    schemaVersion: DATA_LIFECYCLE_ARCHIVE_SCHEMA_VERSION,
    rows: selection.rows,
    cursorRangeStart: rangeStart,
    cursorRangeEnd: newCursorValue,
    requireStore: descriptor.archive.requiresConfiguredStore === true
  });

  if (
    writeResult.rowCount !== selection.rows.length ||
    !(await archivePort.verify(
      writeResult.artifactLocation,
      writeResult.checksumHex
    ))
  ) {
    throw new ArchiveVerificationError(descriptor.key);
  }

  const archived = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const manifest = await insertArchiveManifest(tx, tenantId, {
        descriptorKey: descriptor.key,
        archivePort: archivePort.kind,
        artifactLocation: writeResult.artifactLocation,
        rowCount: writeResult.rowCount,
        cursorRangeStart: rangeStart,
        cursorRangeEnd: newCursorValue,
        checksumHex: writeResult.checksumHex,
        schemaVersion: DATA_LIFECYCLE_ARCHIVE_SCHEMA_VERSION,
        format: descriptor.archive.format ?? "jsonl",
        restoreProcedureRef: writeResult.restoreProcedureRef,
        correlationId
      });
      await markArchiveManifestStatus(tx, tenantId, manifest.id, "verified");
      await upsertCursor(tx, tenantId, descriptor.key, "archive", {
        cursorValue: newCursorValue,
        status: "in_progress"
      });

      if (!archivedColumn) return selection.rows.length;

      const marked = await markArchivedRows(
        tx,
        table,
        assertSafeIdentifier(descriptor.tenantColumn ?? "tenant_id", "column"),
        archivedColumn,
        tenantId,
        selection.rows
      );

      // Written but not marked would look like "nothing left to archive". The
      // throw also takes back the manifest and the cursor.
      if (marked === 0) {
        throw new Error(
          `data-lifecycle archive: descriptor "${descriptor.key}" wrote ${selection.rows.length} row(s) and marked none as archived`
        );
      }

      return marked;
    },
    { workClass: "maintenance" }
  );

  return { count: archived };
}

/**
 * The manifests of one descriptor whose cursor range holds the row `r`. The
 * stored range went through a JS `Date`, so it is cut to milliseconds: hence
 * the millisecond added to its end.
 */
function coveringManifestSql(
  tenantColumn: string,
  cursorColumn: string,
  keyParameter: number
): string {
  return `SELECT 1 FROM awcms_data_lifecycle_archive_manifests AS m WHERE m.tenant_id = r.${tenantColumn} AND m.descriptor_key = $${keyParameter} AND m.status <> 'deleted' AND r.${cursorColumn} >= m.cursor_range_start AND r.${cursorColumn} < m.cursor_range_end + interval '1 millisecond'`;
}

/** What reading back the artifacts behind a purge found. */
export type ArchiveCover = {
  /** Manifests whose artifact verified just now. */
  verifiedManifestIds: string[];
  /** Artifacts that did not verify, plus due rows that no manifest covers. */
  problems: number;
};

/**
 * A row marked by an earlier run may have outlived its artifact (Issue #1397).
 * Reads back every artifact whose range overlaps the marked rows that are due.
 * The purge accepts a row only if a manifest covers it and every manifest that
 * does was verified here, so the artifact that holds the row is among them.
 */
export async function verifyArchiveCover(
  sql: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  archivePort: ArchivePort
): Promise<ArchiveCover> {
  const tenantColumn = assertSafeIdentifier(
    descriptor.tenantColumn ?? "tenant_id",
    "column"
  );

  const found = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const { table, cursorColumn, where, archivedColumn, params } =
        purgeCandidates(
          descriptor,
          tenantId,
          cutoff,
          // Unlocked: this only picks artifacts to read; the purge asks again.
          await releasedForeignAccounts(tx, descriptor, tenantId, cutoff, {
            lock: false
          })
        );
      const due = `${where} AND r.${archivedColumn} IS NOT NULL`;
      const [range] = (await tx.unsafe(
        `SELECT min(r.${cursorColumn}) AS first, max(r.${cursorColumn}) AS last FROM ${table} AS r WHERE ${due}`,
        [...params]
      )) as { first: Date | null; last: Date | null }[];

      if (!range?.first || !range.last) return { manifests: [], uncovered: 0 };

      const values = [...params];
      const [count] = (await tx.unsafe(
        `SELECT count(*)::int AS uncovered FROM ${table} AS r WHERE ${due} AND NOT EXISTS (${coveringManifestSql(tenantColumn, cursorColumn, values.push(descriptor.key))})`,
        values
      )) as { uncovered: number }[];
      const manifests = (await tx.unsafe(
        `SELECT m.id, m.artifact_location, m.checksum_hex FROM awcms_data_lifecycle_archive_manifests AS m WHERE m.tenant_id = $1 AND m.descriptor_key = $2 AND m.status <> 'deleted' AND m.cursor_range_start < $3::timestamptz + interval '1 millisecond' AND m.cursor_range_end + interval '1 millisecond' > $4`,
        [tenantId, descriptor.key, range.last, range.first]
      )) as {
        id: string;
        artifact_location: string;
        checksum_hex: string;
      }[];

      return { manifests, uncovered: count?.uncovered ?? 0 };
    },
    { workClass: "maintenance" }
  );

  // Outside any transaction: reading artifacts is the provider's I/O.
  const verifiedManifestIds: string[] = [];
  let problems = found.uncovered;

  for (const manifest of found.manifests) {
    if (
      await archivePort.verify(
        manifest.artifact_location,
        manifest.checksum_hex
      )
    ) {
      verifiedManifestIds.push(manifest.id);
    } else {
      problems += 1;
    }
  }

  return { verifiedManifestIds, problems };
}

/**
 * One bounded purge pass — pure DB operation (no external I/O), so
 * SELECT+DELETE+cursor-advance all happen in ONE transaction, mirroring
 * `purgeExpiredAuditEvents`'s bounded-DELETE-with-RETURNING shape.
 *
 * TOCTOU fix: holds are re-fetched FRESH inside this pass's own transaction on
 * every call — see `runGenericArchivePass`'s matching comment above.
 */
export async function runGenericPurgePass(
  sql: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  correlationId: string,
  /** From `verifyArchiveCover`; required with `requiresConfiguredStore`. */
  verifiedManifestIds?: readonly string[]
): Promise<{ count: number }> {
  if (descriptor.deletion.mode !== "hard_delete") {
    throw new Error(
      `data-lifecycle archive/purge: descriptor "${descriptor.key}" declares executionMode "generic" with deletion.mode "${descriptor.deletion.mode}" — only "hard_delete" is implemented by this engine today (see module README Limitations). Refusing to execute.`
    );
  }

  if (descriptor.cursorColumnType === "date" && descriptor.archive.archivable) {
    throw new Error(
      `data-lifecycle archive/purge: descriptor "${descriptor.key}" has a date cursor and is archivable; rows sharing a day cannot be resumed safely (purge without archive). Refusing to execute.`
    );
  }

  const needsCover = descriptor.archive.requiresConfiguredStore === true;
  if (needsCover && !verifiedManifestIds) {
    throw new Error(
      `data-lifecycle archive/purge: descriptor "${descriptor.key}" needs the verified artifacts of its rows. Refusing to execute.`
    );
  }

  // Nothing goes by age, so the worker needs no DELETE on this table at all.
  if (descriptor.purgeableRows?.rows === "none") return { count: 0 };

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const freshHolds = await fetchActiveLegalHoldsForSweep(tx, tenantId);
      if (evaluateLegalHoldForDescriptor(freshHolds, descriptor.key).held) {
        return { count: 0 };
      }

      // Asked again here, under the retention lock: a processing restriction
      // recorded since the archive keeps its rows (Issue #1397).
      const candidates = purgeCandidates(
        descriptor,
        tenantId,
        cutoff,
        await releasedForeignAccounts(tx, descriptor, tenantId, cutoff, {
          lock: true
        })
      );
      const { table, cursorColumn, archivedColumn, params } = candidates;
      // A marked table: a row without the mark was never archived and never
      // goes, however old the newest artifact is (Issue #2463).
      const where =
        descriptor.archive.archivable && archivedColumn
          ? `${candidates.where} AND r.${archivedColumn} IS NOT NULL`
          : candidates.where;

      let archivedThroughBound: Date | null = null;
      if (descriptor.archive.archivable && !archivedColumn) {
        const archivedThrough = await findArchivedThroughCursor(
          tx,
          tenantId,
          descriptor.key
        );
        if (!archivedThrough) {
          // Archivable but nothing archived yet — never purge ahead of the
          // archive step (would silently defeat the archive policy).
          return { count: 0 };
        }
        // CURSOR_BOUNDARY_SAFETY_MARGIN_MS: `archivedThrough` came back from
        // Postgres as a JS `Date`, which only has millisecond resolution —
        // `timestamptz` has microsecond resolution, so the TRUE value of the row
        // that produced this boundary is silently TRUNCATED DOWN by up to 999
        // microseconds on this round-trip. Padding the upper bound by 1ms
        // guarantees it stays >= the true boundary row's value, so that row is
        // correctly included — see this file's own header "KNOWN LIMITATION" for
        // the narrow remaining edge case this trades for.
        archivedThroughBound = applyCursorBoundarySafetyMargin(archivedThrough);
      }

      const pkColumns = (await resolvePrimaryKeyColumns(tx, table))
        .map((column) => `r."${column}"`)
        .join(", ");
      const values = [...params];
      const archivedOnly = archivedThroughBound
        ? ` AND r.${cursorColumn} <= ${cursorBoundSql(descriptor.cursorColumnType, values.push(archivedThroughBound))}`
        : "";
      let covered = "";
      if (needsCover) {
        const manifests = coveringManifestSql(
          assertSafeIdentifier(
            descriptor.tenantColumn ?? "tenant_id",
            "column"
          ),
          cursorColumn,
          values.push(descriptor.key)
        );
        const verified = values.push(verifiedManifestIds!.join(","));
        covered = ` AND EXISTS (${manifests}) AND NOT EXISTS (${manifests} AND m.id::text <> ALL (string_to_array($${verified}, ',')))`;
      }
      // The condition stands in both places. The inner one picks the batch; the
      // outer one is asked again when another transaction changed the row in
      // between (READ COMMITTED), for example a subscriber who confirms now.
      const deleted = (await tx.unsafe(
        `DELETE FROM ${table} AS r
         WHERE ${where}
           AND (${pkColumns}) IN (
             SELECT ${pkColumns} FROM ${table} AS r
             WHERE ${where}${archivedOnly}${covered}
             ORDER BY r.${cursorColumn} ASC
             LIMIT $${values.push(descriptor.batchLimit)}
           )
         RETURNING r.${cursorColumn} AS cursor_value`,
        values
      )) as { cursor_value: unknown }[];

      if (deleted.length === 0) {
        await upsertCursor(tx, tenantId, descriptor.key, "purge", {
          cursorValue: null,
          status: "completed"
        });
        return { count: 0 };
      }

      const maxCursorValue = deleted
        .map((row) => toDate(row.cursor_value))
        .reduce((max, value) => (value > max ? value : max));

      await upsertCursor(tx, tenantId, descriptor.key, "purge", {
        cursorValue: maxCursorValue,
        status: "in_progress"
      });

      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: DATA_LIFECYCLE_MODULE_KEY,
        action: "purge",
        resourceType: descriptor.key,
        severity: "warning",
        message: `Purged ${deleted.length} row(s) of "${descriptor.key}" past its retention cutoff (generic engine).`,
        attributes: {
          descriptorKey: descriptor.key,
          purgedCount: deleted.length,
          cutoffIso: cutoff.toISOString()
        },
        correlationId
      });

      return { count: deleted.length };
    },
    { workClass: "maintenance" }
  );
}

/**
 * One batch of a tenant `definer` descriptor: the same retention lock, legal
 * hold check, cursor and audit event as the generic pass, but the function of
 * the migration decides which rows go.
 *
 * The purge returns one number. Where the descriptor counts linked rows, the
 * audit event states how many of them went: that count before the batch minus
 * the count after it, in the same transaction.
 */
export async function runDefinerPurgePass(
  sql: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  correlationId: string
): Promise<{ count: number }> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const freshHolds = await fetchActiveLegalHoldsForSweep(tx, tenantId);
      if (evaluateLegalHoldForDescriptor(freshHolds, descriptor.key).held) {
        return { count: 0 };
      }

      const linkedBefore = await countDefinerLinked(
        tx,
        descriptor,
        tenantId,
        cutoff
      );
      const count = await purgeDefinerBatch(tx, descriptor, tenantId, cutoff);
      let linked: number | undefined;

      if (linkedBefore !== undefined && count > 0) {
        const linkedAfter = await countDefinerLinked(
          tx,
          descriptor,
          tenantId,
          cutoff
        );

        // Bounded by the batch: a link removed by someone else in between is
        // not one this batch deleted.
        linked = Math.min(
          count,
          Math.max(0, linkedBefore - (linkedAfter ?? 0))
        );
      }

      await upsertCursor(tx, tenantId, descriptor.key, "purge", {
        cursorValue: null,
        status: count === 0 ? "completed" : "in_progress"
      });

      if (count > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: DATA_LIFECYCLE_MODULE_KEY,
          action: "purge",
          resourceType: descriptor.key,
          severity: "warning",
          message: `Purged ${count} row(s) of "${descriptor.key}" past its retention cutoff (definer function)${linked === undefined ? "" : `, ${linked} of them linked row(s)`}.`,
          attributes: {
            descriptorKey: descriptor.key,
            purgedCount: count,
            ...(linked === undefined ? {} : { purgedLinkedCount: linked }),
            cutoffIso: cutoff.toISOString()
          },
          correlationId
        });
      }

      return { count };
    },
    { workClass: "maintenance" }
  );
}

/**
 * The `global` `definer` descriptors, once per run. No tenant, so no legal hold
 * (the registry refuses one), no run row and no audit event: a log line says how
 * many rows were due or went.
 */
async function runGlobalDefinerPurges(
  sql: Bun.SQL,
  ctx: { dryRun: boolean; correlationId: string; signal?: AbortSignal },
  descriptors: readonly HighVolumeTableDescriptor[],
  now: Date,
  maxPasses: number | undefined
): Promise<{
  purged: number;
  dryRunEligible: number;
  hitPassLimit: string[];
  failures: string[];
}> {
  const totals = {
    purged: 0,
    dryRunEligible: 0,
    hitPassLimit: [] as string[],
    failures: [] as string[]
  };

  for (const descriptor of descriptors) {
    if (ctx.signal?.aborted) break;

    const cutoff = computeCutoff(descriptor, now);

    try {
      let count: number;

      if (ctx.dryRun) {
        count = await sql.begin((tx) =>
          countDefinerEligible(tx, descriptor, null, cutoff)
        );
        totals.dryRunEligible += count;
      } else {
        const outcome = await runBoundedBatches(
          async () => ({
            count: await sql.begin((tx) =>
              purgeDefinerBatch(tx, descriptor, null, cutoff)
            )
          }),
          { signal: ctx.signal, maxPasses }
        );
        count = outcome.totalCount;
        totals.purged += count;
        if (outcome.hitPassLimit) {
          totals.hitPassLimit.push(`global:${descriptor.key}`);
        }
      }

      log("info", "data_lifecycle.global_descriptor_pass", {
        moduleKey: DATA_LIFECYCLE_MODULE_KEY,
        descriptorKey: descriptor.key,
        dryRun: ctx.dryRun,
        rowCount: count,
        cutoffIso: cutoff.toISOString(),
        correlationId: ctx.correlationId
      });
    } catch (error) {
      // tx-swallow-ok: the failed statement ran in its own transaction, which
      // is already rolled back here.
      totals.failures.push(`global:${descriptor.key}`);
      log("warning", "data_lifecycle.descriptor_failed", {
        moduleKey: DATA_LIFECYCLE_MODULE_KEY,
        descriptorKey: descriptor.key,
        runType: ctx.dryRun ? "dry_run" : "purge",
        errorCode: lifecycleFailureCode(error),
        correlationId: ctx.correlationId
      });
    }
  }

  return totals;
}

/**
 * A short, row-free code for a failure: the PostgreSQL SQLSTATE when there is
 * one (`42501` is `permission denied`), otherwise the error's constructor name.
 * Never the message, which for a database error can quote a table, a column or
 * a value (Issue #1040).
 */
export function lifecycleFailureCode(error: unknown): string {
  // Bun.SQL puts the SQLSTATE in `errno` (and a driver label in `code`);
  // node-postgres-style drivers put it in `code`. Accept either.
  for (const field of ["errno", "code"] as const) {
    const value = (error as Record<string, unknown> | null)?.[field];

    if (typeof value === "string" && /^[0-9A-Z]{5}$/.test(value)) {
      return value;
    }
  }

  const name = (error as { constructor?: { name?: unknown } } | null)
    ?.constructor?.name;

  return typeof name === "string" && /^[A-Za-z0-9_]{1,64}$/.test(name)
    ? name
    : "unknown";
}

const INSUFFICIENT_PRIVILEGE = "42501";

/**
 * Is this failure the EXPECTED one: a delegated snapshot of a table the worker
 * is deliberately not allowed to read (Issue #1040)? Both halves must hold, the
 * table on the shrink-only baseline AND `insufficient_privilege`. A different
 * SQLSTATE on a baseline table (a dropped column, a broken index) is a real
 * fault and must not hide behind the baseline.
 */
export function isKnownUnreadableDelegatedFailure(
  tableName: string,
  error: unknown
): boolean {
  return (
    KNOWN_UNREADABLE_DELEGATED_TABLES.includes(tableName) &&
    lifecycleFailureCode(error) === INSUFFICIENT_PRIVILEGE
  );
}

/**
 * Records that one descriptor's pass failed, and says so in the log, without
 * letting the failure take the rest of the tenant's pass with it (Issue #1040).
 *
 * Logs the descriptor key and a redacted code only. If even the bookkeeping
 * write fails (for example the worker cannot INSERT into the runs table), that
 * is logged and swallowed too: the caller's loop must reach the next descriptor.
 */
async function recordDescriptorFailure(
  sql: Bun.SQL,
  tenantId: string,
  descriptor: HighVolumeTableDescriptor,
  runType: "dry_run" | "archive" | "purge",
  correlationId: string,
  startedAt: Date,
  error: unknown,
  expected = false
): Promise<void> {
  const errorCode = lifecycleFailureCode(error);

  log(
    expected ? "info" : "warning",
    expected
      ? "data_lifecycle.descriptor_known_unreadable"
      : "data_lifecycle.descriptor_failed",
    {
      moduleKey: DATA_LIFECYCLE_MODULE_KEY,
      tenantId,
      descriptorKey: descriptor.key,
      runType,
      errorCode,
      correlationId
    }
  );

  try {
    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) =>
        recordLifecycleRun(tx, tenantId, {
          descriptorKey: descriptor.key,
          runType,
          status: "failed",
          eligibleCount: 0,
          heldCount: 0,
          archivedCount: 0,
          purgeableCount: 0,
          purgedCount: 0,
          blockedCount: 0,
          errorCount: 1,
          cutoffAt: null,
          correlationId,
          startedAt,
          finishedAt: new Date()
        }),
      { workClass: "maintenance" }
    );
  } catch (recordError) {
    log("warning", "data_lifecycle.descriptor_failure_unrecorded", {
      moduleKey: DATA_LIFECYCLE_MODULE_KEY,
      tenantId,
      descriptorKey: descriptor.key,
      errorCode: lifecycleFailureCode(recordError),
      correlationId
    });
  }
}

export type DataLifecycleArchivePurgeResult = {
  tenantsChecked: number;
  descriptorsGeneric: number;
  descriptorsDelegated: number;
  totalArchived: number;
  totalPurged: number;
  totalDryRunEligible: number;
  tenantsHitPassLimit: string[];
  /** `<tenantId>:<descriptorKey>` for every descriptor whose pass threw (Issue #1040). */
  descriptorFailures: string[];
  /**
   * `<tenantId>:<descriptorKey>` for delegated snapshots that failed with
   * `42501` on a table in `KNOWN_UNREADABLE_DELEGATED_TABLES`. Expected, so
   * they do NOT make the job `partial` (Issue #1040).
   */
  knownUnreadableDelegated: string[];
  /**
   * Tenants per descriptor for payroll tables the worker may not count
   * (`PAYROLL_NOT_COUNTED_DELEGATED_TABLES`, Issue #957). No query runs and no
   * run row is written; the outcome names them so the gap is visible. A count and
   * not a list of tenants: it applies to every tenant on every run.
   */
  notCountedPayrollDelegated: Record<string, number>;
  /**
   * `<tenantId>:<descriptorKey>` for tables with rows due that were left alone
   * because there is no archive store (`archive.requiresConfiguredStore`,
   * Issue #1397): none configured, or none in place. Makes the job `partial`.
   */
  archiveStoreMissing: string[];
};

/**
 * The job-level verdict for a result (Issue #1040). `partial`, which the runner
 * turns into a non-zero exit code, is for what an operator must look at: an
 * unfinished backlog or a descriptor that failed unexpectedly. Expected
 * known-unreadable delegated snapshots are reported but never make it partial,
 * or the daily job would alarm on every run.
 */
export function summarizeArchivePurgeOutcome(
  result: DataLifecycleArchivePurgeResult
): { status: "success" | "partial"; detail: string | undefined } {
  const hitPassLimit = result.tenantsHitPassLimit.length > 0;
  const failures = result.descriptorFailures.length;

  if (hitPassLimit) {
    return {
      status: "partial",
      detail: `Backlog not fully drained for: ${result.tenantsHitPassLimit.join(", ")}`
    };
  }

  if (failures > 0) {
    return {
      status: "partial",
      detail: `${failures} descriptor pass(es) failed (tenant:descriptor): ${result.descriptorFailures.join(", ")}`
    };
  }

  if (result.archiveStoreMissing.length > 0) {
    return {
      status: "partial",
      detail: `Nothing archived or purged for ${result.archiveStoreMissing.length} table(s) with rows due, because DATA_LIFECYCLE_ARCHIVE_ROOT_PATH is not set or has no .awcms-archive-store file (tenant:descriptor): ${result.archiveStoreMissing.join(", ")}`
    };
  }

  const known = result.knownUnreadableDelegated.length;
  const payroll = Object.entries(result.notCountedPayrollDelegated);
  const details = [
    ...(known > 0
      ? [
          `${known} delegated snapshot(s) skipped as known-unreadable (tenant:descriptor): ${result.knownUnreadableDelegated.join(", ")}`
        ]
      : []),
    ...(payroll.length > 0
      ? [
          `${payroll.length} payroll table(s) not counted, by design (descriptor: tenants): ${payroll.map(([key, tenants]) => `${key}: ${tenants}`).join(", ")}`
        ]
      : [])
  ];

  return {
    status: "success",
    detail: details.length > 0 ? details.join("; ") : undefined
  };
}

export type RunArchivePurgeOptions = {
  now?: Date;
  archivePort: ArchivePort;
  /**
   * Whether the operator named the archive store. Absent means no: a table with
   * `archive.requiresConfiguredStore` is then neither archived nor purged. The
   * port's `isStoreReady` has to agree.
   */
  archiveStoreConfigured?: boolean;
  tenants?: TenantRow[];
  maxPasses?: number;
};

/**
 * Core logic, extracted from `scripts/data-lifecycle-archive-purge.ts`'s
 * `main()` so integration tests can exercise real multi-tenant iteration without
 * spawning a subprocess — same pattern `runAuditLogPurge`/
 * `runVisitorAnalyticsPurge` already established.
 */
export async function runDataLifecycleArchivePurge(
  sql: Bun.SQL,
  ctx: {
    dryRun: boolean;
    correlationId: string;
    signal?: AbortSignal;
  },
  options: RunArchivePurgeOptions
): Promise<DataLifecycleArchivePurgeResult> {
  const now = options.now ?? new Date();
  const declared = collectHighVolumeTableDescriptors(listModules());
  const allDescriptors = declared.filter(
    (descriptor) => descriptor.scope === "tenant"
  );
  // The tables the engine purges itself: by its own statements, or through the
  // functions of a `definer` descriptor.
  const genericDescriptors = allDescriptors.filter(
    (descriptor) =>
      descriptor.executionMode === "generic" ||
      descriptor.executionMode === "definer"
  );
  const globalDefinerDescriptors = declared.filter(
    (descriptor) =>
      descriptor.scope === "global" && descriptor.executionMode === "definer"
  );
  const delegatedDescriptors = allDescriptors.filter(
    (descriptor) => descriptor.executionMode === "delegated"
  );

  const tenants = options.tenants ?? (await fetchRetentionTenants(sql));

  let totalArchived = 0;
  let totalPurged = 0;
  let totalDryRunEligible = 0;
  const tenantsHitPassLimit: string[] = [];
  const descriptorFailures: string[] = [];
  const knownUnreadableDelegated: string[] = [];
  const notCountedPayrollDelegated: Record<string, number> = {};
  const archiveStoreMissing: string[] = [];

  for (const tenant of tenants) {
    if (ctx.signal?.aborted) {
      break;
    }

    const activeHolds: LegalHoldRecord[] = await withTenantOrThrow(
      sql,
      tenant.id,
      (tx) => fetchActiveLegalHoldsForPlanning(tx, tenant.id),
      { workClass: "maintenance" }
    );

    for (const descriptor of delegatedDescriptors) {
      if (
        Object.hasOwn(
          PAYROLL_NOT_COUNTED_DELEGATED_TABLES,
          descriptor.tableName
        )
      ) {
        notCountedPayrollDelegated[descriptor.key] =
          (notCountedPayrollDelegated[descriptor.key] ?? 0) + 1;
        continue;
      }

      const startedAt = new Date();

      try {
        const snapshot = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            planLifecycleDryRun(tx, descriptor, tenant.id, activeHolds, now),
          { workClass: "maintenance" }
        );
        totalDryRunEligible += snapshot.eligibleCount;

        await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            recordLifecycleRun(tx, tenant.id, {
              descriptorKey: descriptor.key,
              runType: "dry_run",
              status: "completed",
              eligibleCount: snapshot.eligibleCount,
              heldCount: snapshot.heldCount,
              archivedCount: snapshot.archivedCount,
              purgeableCount: snapshot.purgeableCount,
              purgedCount: 0,
              blockedCount: snapshot.blockedCount,
              errorCount: 0,
              cutoffAt: snapshot.cutoffAt,
              correlationId: ctx.correlationId,
              startedAt,
              finishedAt: new Date()
            }),
          { workClass: "maintenance" }
        );
      } catch (error) {
        const expected = isKnownUnreadableDelegatedFailure(
          descriptor.tableName,
          error
        );

        (expected ? knownUnreadableDelegated : descriptorFailures).push(
          `${tenant.id}:${descriptor.key}`
        );
        await recordDescriptorFailure(
          sql,
          tenant.id,
          descriptor,
          "dry_run",
          ctx.correlationId,
          startedAt,
          error,
          expected
        );
      }
    }

    for (const descriptor of genericDescriptors) {
      const startedAt = new Date();
      const cutoff = computeCutoff(descriptor, now);

      try {
        // `activeHolds` here is used ONLY for this tenant-scoped REPORTING snapshot
        // (`awcms_data_lifecycle_runs`) — a once-per-tenant fetch is fine for a
        // compliance-audit record. The REAL archive/purge execution below
        // re-fetches holds fresh inside every single batch pass
        // (`runGenericArchivePass`/`runGenericPurgePass` themselves) — see the
        // TOCTOU fix comment on those functions.
        const snapshot = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            planLifecycleDryRun(tx, descriptor, tenant.id, activeHolds, now),
          { workClass: "maintenance" }
        );

        let archivedThisRun = 0;
        let purgedThisRun = 0;
        let hitPassLimit = false;
        let coverProblems = 0;
        const storeMissing =
          descriptor.archive.requiresConfiguredStore === true &&
          (options.archiveStoreConfigured !== true ||
            !(await options.archivePort.isStoreReady()));

        // Only when rows wait, so a new deployment raises no alarm.
        if (storeMissing && snapshot.eligibleCount > snapshot.heldCount) {
          archiveStoreMissing.push(`${tenant.id}:${descriptor.key}`);
          log("warning", "data_lifecycle.archive_store_missing", {
            moduleKey: DATA_LIFECYCLE_MODULE_KEY,
            tenantId: tenant.id,
            descriptorKey: descriptor.key,
            dueCount: snapshot.eligibleCount - snapshot.heldCount,
            correlationId: ctx.correlationId
          });
        }

        if (!ctx.dryRun && !storeMissing) {
          if (descriptor.archive.archivable) {
            const archiveOutcome = await runBoundedBatches(
              () =>
                runGenericArchivePass(
                  sql,
                  descriptor,
                  tenant.id,
                  cutoff,
                  options.archivePort,
                  ctx.correlationId
                ),
              { signal: ctx.signal, maxPasses: options.maxPasses }
            );
            archivedThisRun = archiveOutcome.totalCount;
            hitPassLimit ||= archiveOutcome.hitPassLimit;
          }

          const cover = descriptor.archive.requiresConfiguredStore
            ? await verifyArchiveCover(
                sql,
                descriptor,
                tenant.id,
                cutoff,
                options.archivePort
              )
            : undefined;
          coverProblems = cover?.problems ?? 0;

          const purgeOutcome = await runBoundedBatches(
            () =>
              descriptor.executionMode === "definer"
                ? runDefinerPurgePass(
                    sql,
                    descriptor,
                    tenant.id,
                    cutoff,
                    ctx.correlationId
                  )
                : runGenericPurgePass(
                    sql,
                    descriptor,
                    tenant.id,
                    cutoff,
                    ctx.correlationId,
                    cover?.verifiedManifestIds
                  ),
            { signal: ctx.signal, maxPasses: options.maxPasses }
          );
          purgedThisRun = purgeOutcome.totalCount;
          hitPassLimit ||= purgeOutcome.hitPassLimit;
        }

        // The rows behind a missing or changed artifact stay, and say so.
        if (coverProblems > 0) {
          descriptorFailures.push(`${tenant.id}:${descriptor.key}`);
          log("warning", "data_lifecycle.archive_cover_broken", {
            moduleKey: DATA_LIFECYCLE_MODULE_KEY,
            tenantId: tenant.id,
            descriptorKey: descriptor.key,
            problemCount: coverProblems,
            correlationId: ctx.correlationId
          });
        }

        totalArchived += archivedThisRun;
        totalPurged += purgedThisRun;
        if (hitPassLimit) {
          tenantsHitPassLimit.push(tenant.id);
        }

        await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            recordLifecycleRun(tx, tenant.id, {
              descriptorKey: descriptor.key,
              runType: ctx.dryRun
                ? "dry_run"
                : descriptor.archive.archivable
                  ? "archive"
                  : "purge",
              status:
                hitPassLimit || coverProblems > 0 ? "partial" : "completed",
              eligibleCount: snapshot.eligibleCount,
              heldCount: snapshot.heldCount,
              archivedCount: snapshot.archivedCount,
              purgeableCount: snapshot.purgeableCount,
              purgedCount: purgedThisRun,
              blockedCount: snapshot.blockedCount,
              errorCount: coverProblems,
              cutoffAt: snapshot.cutoffAt,
              correlationId: ctx.correlationId,
              startedAt,
              finishedAt: new Date()
            }),
          { workClass: "maintenance" }
        );
      } catch (error) {
        // tx-swallow-ok: The handle here is a pooled client, not a
        // transaction (each statement autocommits), so a caught failure
        // leaves nothing aborted.
        descriptorFailures.push(`${tenant.id}:${descriptor.key}`);
        await recordDescriptorFailure(
          sql,
          tenant.id,
          descriptor,
          ctx.dryRun
            ? "dry_run"
            : descriptor.archive.archivable
              ? "archive"
              : "purge",
          ctx.correlationId,
          startedAt,
          error
        );
      }
    }
  }

  const global = await runGlobalDefinerPurges(
    sql,
    ctx,
    globalDefinerDescriptors,
    now,
    options.maxPasses
  );
  totalPurged += global.purged;
  totalDryRunEligible += global.dryRunEligible;
  tenantsHitPassLimit.push(...global.hitPassLimit);
  descriptorFailures.push(...global.failures);

  return {
    tenantsChecked: tenants.length,
    descriptorsGeneric:
      genericDescriptors.length + globalDefinerDescriptors.length,
    descriptorsDelegated: delegatedDescriptors.length,
    totalArchived,
    totalPurged,
    totalDryRunEligible,
    tenantsHitPassLimit,
    descriptorFailures,
    knownUnreadableDelegated,
    notCountedPayrollDelegated,
    archiveStoreMissing
  };
}
