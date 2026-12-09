/**
 * Per-tenant orchestration for the R2 media lifecycle cleanup &
 * reconciliation job (Issue #690, epic #679 platform-hardening —
 * "runtime/worker hardening" wave, following #691/#689/#694/#695/#687/#697).
 * `scripts/news-media-r2-reconcile.ts` is the thin CLI wrapper (`runJob`
 * integration, tenant loop, telemetry); this file holds the actual logic so
 * `tests/integration/news-media-r2-reconciliation-job.integration.test.ts`
 * can exercise it directly against a real Postgres + fake R2 HTTP server,
 * same convention `runAuditLogPurge` (`scripts/audit-log-purge.ts`)
 * established.
 *
 * ## Ordering discipline — two DIFFERENT orderings, each independently justified
 *
 * (Corrected — reviewer finding on PR #718: this header previously claimed
 * a single "DB claim first" ordering applied to "both cleanup paths." It
 * does not; the two paths are ordered oppositely, for two different
 * reasons, neither of which is an oversight.)
 *
 * **`expiredPending` (`cleanupExpiredPending`): DB claim FIRST, R2 delete
 * SECOND.** `r2-backup-lifecycle.md` §2 asks for "hapus objek R2 dulu, baru
 * hapus baris metadata" for CRASH safety, but this path claims the DB row
 * first instead — deliberately:
 *
 * - The DB claim uses the SAME "guarded UPDATE...WHERE, Postgres serializes
 *   concurrent writers" idiom `finalizeNewsMediaUploadSession` already uses
 *   for its own atomic claim — doing the R2 call FIRST would mean a
 *   concurrently in-flight `finalize()` call could win the race AFTER this
 *   job already deleted the object out from under it. Claiming in the DB
 *   first is what makes "never delete a row that is genuinely still being
 *   finalized" possible at all (this repo's critical acceptance criterion
 *   for this job) — `pending_upload`/`uploaded` rows CAN be raced against a
 *   real, concurrently-running upload/finalize flow.
 * - The failure mode the doc's ordering avoids (a stray R2 object with no
 *   matching DB row) is NOT a dead end here — it is EXACTLY the
 *   `orphanInR2` category `news-media-reconciliation-categorization.ts`
 *   independently detects and eventually cleans up on a LATER run. A crash
 *   between this module's DB claim and its R2 delete therefore self-heals,
 *   just on the next scheduled run instead of instantly.
 *
 * There WAS a third path here, `cleanupStaleOrphaned`, and it is gone
 * (finding D16). It cleaned up `status = 'orphaned'` rows past a grace period,
 * and `markNewsMediaObjectOrphaned` was this repo's only writer of that status
 * and had zero callers — so the path ran, found nothing, and printed
 * `staleOrphaned(total=0,deleted=0,deferred=0)` on every run. A zero counter
 * and a clean bucket read identically, which made the summary line a claim
 * nobody could check. Its own docblock even reasoned carefully about a race
 * that could not occur, because no row could be in the state it guarded.
 *
 * ## Idempotency across reruns
 *
 * Every mutation below is a guarded UPDATE/DELETE that only succeeds if the
 * row is STILL in the exact state that made it eligible. Once a row is
 * hard-deleted (`expiredPending`), it no longer appears in the NEXT run's
 * `fetchNewsMediaObjectsForReconciliation` snapshot — so a rerun with nothing new to do performs zero
 * mutations and reports the same `healthy` set, by construction, not by a
 * separate "already processed" bookkeeping mechanism.
 *
 * ## Provider outage handling
 *
 * `r2Client.listObjects`/`deleteObject` never throw (same convention as
 * every other method on `NewsMediaR2Client` — see that file's header) — a
 * provider error is a normal `{ ok: false, error }` return. A `listObjects`
 * failure aborts THIS TENANT's reconciliation only (returns
 * `r2ListFailed: true`, no DB mutation attempted, `orphanInR2` cannot be
 * computed without a listing) and the caller continues to the next tenant —
 * one tenant's R2 outage never blocks another tenant's, and never blocks
 * unrelated DB-only work elsewhere in the process. A `deleteObject` failure
 * for one candidate is deferred (counted, logged, left for the next run) —
 * it never aborts the rest of that tenant's cleanup loop.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { fetchActiveTenants } from "../../../lib/jobs/batching";
import {
  categorizeNewsMediaReconciliation,
  isOrphanInR2EligibleForDeletion,
  type NewsMediaExpiredPendingEntry,
  type NewsMediaOrphanInDbEntry,
  type NewsMediaOrphanInR2Entry,
  type NewsMediaReconciliationDbRow
} from "../domain/media-reconciliation-categorization";
import type { NewsMediaR2Config } from "../domain/media-r2-config";
import { effectivePendingTtlMinutes } from "../domain/media-r2-public-config";
import type { NewsMediaR2Client } from "../infrastructure/media-r2-client";
import {
  fetchNewsMediaObjectsForReconciliation,
  markNewsMediaObjectFailed,
  NEWS_MEDIA_RECONCILIATION_SNAPSHOT_LIMIT,
  objectKeyExistsForTenant,
  purgeExpiredPendingNewsMediaObject,
  type NewsMediaReconciliationSnapshotRow
} from "./media-object-directory";
import { isObjectKeyPurgedWithinGrace } from "./media-registry-tombstones";

/** Safety bound on R2 `list()` pages fetched per tenant per run — mirrors `src/lib/jobs/batching.ts`'s `DEFAULT_MAX_PASSES` reasoning (a single run must never page through an unbounded bucket forever). At the R2 API's own default page size (1000 keys), 50 pages is up to 50,000 objects per tenant per run; a bucket with more is only PARTIALLY reconciled this run (`r2ListTruncated: true`), fully caught up over subsequent runs. */
export const MAX_R2_LIST_PAGES = 50;

const R2_LIST_PAGE_MAX_KEYS = 1000;

export type NewsMediaReconciliationOptions = {
  now?: Date;
  dryRun?: boolean;
  signal?: AbortSignal;
  /**
   * ADR-0186: the PRIVATE bucket's client and the name of that bucket. Absent
   * (or `null`) means private media is not reachable from this job: private rows
   * are skipped and counted, never reconciled through the public client.
   */
  privateStorage?: { client: NewsMediaR2Client; bucket: string } | null;
  /** Test-only override for `R2_LIST_PAGE_MAX_KEYS` (defaults to the real R2 page size, 1000) — lets integration tests exercise multi-page pagination deterministically with a handful of fake objects instead of needing thousands. Not a new CLI flag; production always uses the real default. */
  pageSize?: number;
};

export type NewsMediaTenantReconciliationResult = {
  tenantId: string;
  dryRun: boolean;
  /** `true` if `fetchNewsMediaObjectsForReconciliation` returned exactly its `limit` — this tenant's DB snapshot may be incomplete this run. */
  dbSnapshotTruncated: boolean;
  /** `true` if R2 `listObjects` hit `MAX_R2_LIST_PAGES` before `isTruncated` was `false` — this tenant's R2 listing may be incomplete this run. */
  r2ListTruncated: boolean;
  /** `true` if `listObjects` returned a provider error at any page — no categorization/cleanup was attempted for this tenant this run. */
  r2ListFailed: boolean;
  r2ListError?: string;
  /**
   * Private rows that were NOT reconciled this run: no private storage was handed
   * to the job, or the row was recorded against another bucket (ADR-0186 section
   * 8). Reported so the absence of a private pass is visible, never silent.
   */
  privateRowsSkipped: number;
  healthyCount: number;
  orphanInDb: NewsMediaOrphanInDbEntry[];
  expiredPending: {
    total: number;
    deleted: number;
    racedSkipped: number;
    deferred: number;
  };
  orphanInR2: {
    total: number;
    eligible: number;
    deleted: number;
    raceAverted: number;
    /** Eligible by age but the registry row was purged less than the bytes' grace ago (Issue #1819): left in R2 this run. */
    heldByPurgeGrace: number;
    deferred: number;
    /** Eligible-but-not-yet-acted-on entries (dry-run, or not reached due to `signal` abort) — capped for telemetry size. */
    reported: NewsMediaOrphanInR2Entry[];
  };
};

function tenantObjectKeyPrefix(tenantId: string): string {
  return `news-media/${tenantId}/`;
}

/** Paginates `r2Client.listObjects` for one tenant's key prefix until `isTruncated` is `false`, `MAX_R2_LIST_PAGES` is hit, `signal` aborts, or a page returns a provider error. */
async function listAllNewsMediaObjectsForTenant(
  r2Client: NewsMediaR2Client,
  tenantId: string,
  signal?: AbortSignal,
  pageSize: number = R2_LIST_PAGE_MAX_KEYS
): Promise<
  | {
      ok: true;
      objects: { key: string; sizeBytes?: number; lastModified?: string }[];
      truncated: boolean;
    }
  | { ok: false; error: string }
> {
  const prefix = tenantObjectKeyPrefix(tenantId);
  const objects: { key: string; sizeBytes?: number; lastModified?: string }[] =
    [];
  let continuationToken: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_R2_LIST_PAGES; page += 1) {
    if (signal?.aborted) {
      truncated = true;
      break;
    }

    const result = await r2Client.listObjects({
      prefix,
      continuationToken,
      maxKeys: pageSize
    });

    if (!result.ok) {
      return { ok: false, error: result.error };
    }

    objects.push(...result.objects);

    if (!result.isTruncated) {
      truncated = false;
      break;
    }

    continuationToken = result.nextContinuationToken;
    if (!continuationToken) {
      // R2 reported more pages but gave no token to continue with —
      // treat as truncated rather than looping forever on an empty token.
      truncated = true;
      break;
    }

    if (page === MAX_R2_LIST_PAGES - 1) {
      truncated = true;
    }
  }

  return { ok: true, objects, truncated };
}

function toReconciliationDbRow(row: {
  id: string;
  objectKey: string;
  status: NewsMediaReconciliationDbRow["status"];
  createdAt: Date;
  orphanedAt: Date | null;
  deletedAt: Date | null;
}): NewsMediaReconciliationDbRow {
  return row;
}

async function cleanupExpiredPending(
  sql: Bun.SQL,
  tenantId: string,
  entries: NewsMediaExpiredPendingEntry[],
  pendingCutoff: Date,
  r2Client: NewsMediaR2Client,
  signal?: AbortSignal
): Promise<{ deleted: number; racedSkipped: number; deferred: number }> {
  let deleted = 0;
  let racedSkipped = 0;
  let deferred = 0;

  for (const entry of entries) {
    if (signal?.aborted) break;

    if (entry.status !== "failed") {
      // Atomic claim — see this file's header. If a concurrent finalize()
      // already moved this row out of pending_upload/uploaded, the guarded
      // UPDATE matches zero rows and we skip it entirely: never touch R2
      // for a row that is genuinely still in flight.
      const claimed = await withTenantOrThrow(
        sql,
        tenantId,
        (tx) =>
          markNewsMediaObjectFailed(tx, tenantId, entry.id, {
            olderThan: pendingCutoff
          }),
        { workClass: "maintenance" }
      );

      if (!claimed) {
        racedSkipped += 1;
        continue;
      }
    }

    const deleteResult = await r2Client.deleteObject(entry.objectKey);

    if (!deleteResult.ok) {
      deferred += 1;
      continue;
    }

    const purged = await withTenantOrThrow(
      sql,
      tenantId,
      (tx) =>
        purgeExpiredPendingNewsMediaObject(
          tx,
          tenantId,
          entry.id,
          pendingCutoff
        ),
      { workClass: "maintenance" }
    );

    if (purged) {
      deleted += 1;
    } else {
      // Already gone (a concurrent run/process purged it first) — not an
      // error, just nothing left for this run to do for this row.
      deferred += 0;
    }
  }

  return { deleted, racedSkipped, deferred };
}

async function cleanupOrphanInR2(
  sql: Bun.SQL,
  tenantId: string,
  entries: NewsMediaOrphanInR2Entry[],
  orphanGraceDays: number,
  r2Client: NewsMediaR2Client,
  signal?: AbortSignal
): Promise<{
  deleted: number;
  raceAverted: number;
  heldByPurgeGrace: number;
  deferred: number;
}> {
  let deleted = 0;
  let raceAverted = 0;
  let heldByPurgeGrace = 0;
  let deferred = 0;

  for (const entry of entries) {
    if (signal?.aborted) break;
    if (!isOrphanInR2EligibleForDeletion(entry, orphanGraceDays)) continue;

    // Race re-check — see news-media-object-directory.ts's
    // `objectKeyExistsForTenant` header for exactly why this MUST be a
    // fresh, targeted point lookup immediately before deleting, not a reuse
    // of the earlier bulk snapshot.
    const stillOrphan = !(await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => objectKeyExistsForTenant(tx, tenantId, entry.objectKey),
      { workClass: "maintenance" }
    ));

    if (!stillOrphan) {
      raceAverted += 1;
      continue;
    }

    // Issue #1819 (audit HIGH-1): the object of a registry row purged by the
    // 180-day retention is older than any grace, so its `lastModified` would let
    // it go in the SAME run. The tombstone carries the clock that matters: the
    // purge. A backup restored inside the window still finds its bytes.
    const withinPurgeGrace = await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => isObjectKeyPurgedWithinGrace(tx, tenantId, entry.objectKey),
      { workClass: "maintenance" }
    );

    if (withinPurgeGrace) {
      heldByPurgeGrace += 1;
      continue;
    }

    const deleteResult = await r2Client.deleteObject(entry.objectKey);

    if (deleteResult.ok) {
      deleted += 1;
    } else {
      deferred += 1;
    }
  }

  return { deleted, raceAverted, heldByPurgeGrace, deferred };
}

const REPORTED_ORPHAN_IN_R2_LIMIT = 100;

/** One bucket class's share of a tenant's reconciliation. */
type PlanResult = Omit<
  NewsMediaTenantReconciliationResult,
  "tenantId" | "dryRun" | "dbSnapshotTruncated" | "privateRowsSkipped"
>;

function emptyPlanResult(): PlanResult {
  return {
    r2ListTruncated: false,
    r2ListFailed: false,
    healthyCount: 0,
    orphanInDb: [],
    expiredPending: { total: 0, deleted: 0, racedSkipped: 0, deferred: 0 },
    orphanInR2: {
      total: 0,
      eligible: 0,
      deleted: 0,
      raceAverted: 0,
      heldByPurgeGrace: 0,
      deferred: 0,
      reported: []
    }
  };
}

/**
 * Reconciles ONE bucket's rows against that bucket's listing, with THAT bucket's
 * client (ADR-0186 section 8). The public and the private bucket each get one
 * pass, with their own rows and their own client; nothing here knows which is
 * which, so a pass cannot reach into the other bucket by accident.
 *
 * `trackedElsewhere` are the keys of the OTHER bucket's rows: not categorised
 * here, but never deletable as an orphan either (see
 * `NewsMediaReconciliationInput.alsoTrackedObjectKeys`).
 */
async function reconcileBucket(
  sql: Bun.SQL,
  tenantId: string,
  config: NewsMediaR2Config,
  bucketRows: NewsMediaReconciliationSnapshotRow[],
  trackedElsewhere: string[],
  r2Client: NewsMediaR2Client,
  now: Date,
  dryRun: boolean,
  options: NewsMediaReconciliationOptions
): Promise<PlanResult> {
  const signal = options.signal;

  const listResult = await listAllNewsMediaObjectsForTenant(
    r2Client,
    tenantId,
    signal,
    options.pageSize
  );

  if (!listResult.ok) {
    return {
      ...emptyPlanResult(),
      r2ListFailed: true,
      r2ListError: listResult.error
    };
  }

  // Never below the database floor of the worker's status guard (sql/920).
  const pendingTtlMinutes = effectivePendingTtlMinutes(
    config.pendingTtlMinutes
  );

  const categorized = categorizeNewsMediaReconciliation({
    dbRows: bucketRows.map(toReconciliationDbRow),
    r2Objects: listResult.objects,
    alsoTrackedObjectKeys: trackedElsewhere,
    now,
    pendingTtlMinutes,
    orphanGraceDays: config.orphanGraceDays
  });

  const pendingCutoff = new Date(now.getTime() - pendingTtlMinutes * 60_000);
  const eligibleCount = categorized.orphanInR2.filter((entry) =>
    isOrphanInR2EligibleForDeletion(entry, config.orphanGraceDays)
  ).length;
  const reported = categorized.orphanInR2.slice(0, REPORTED_ORPHAN_IN_R2_LIMIT);

  if (dryRun) {
    return {
      r2ListTruncated: listResult.truncated,
      r2ListFailed: false,
      healthyCount: categorized.healthy.length,
      orphanInDb: categorized.orphanInDb,
      expiredPending: {
        total: categorized.expiredPending.length,
        deleted: 0,
        racedSkipped: 0,
        deferred: 0
      },
      orphanInR2: {
        total: categorized.orphanInR2.length,
        eligible: eligibleCount,
        deleted: 0,
        raceAverted: 0,
        heldByPurgeGrace: 0,
        deferred: 0,
        reported
      }
    };
  }

  const expiredPendingResult = await cleanupExpiredPending(
    sql,
    tenantId,
    categorized.expiredPending,
    pendingCutoff,
    r2Client,
    signal
  );

  const orphanInR2Result = await cleanupOrphanInR2(
    sql,
    tenantId,
    categorized.orphanInR2,
    config.orphanGraceDays,
    r2Client,
    signal
  );

  return {
    r2ListTruncated: listResult.truncated,
    r2ListFailed: false,
    healthyCount: categorized.healthy.length,
    orphanInDb: categorized.orphanInDb,
    expiredPending: {
      total: categorized.expiredPending.length,
      ...expiredPendingResult
    },
    orphanInR2: {
      total: categorized.orphanInR2.length,
      eligible: eligibleCount,
      ...orphanInR2Result,
      reported
    }
  };
}

function mergePlanResults(
  first: PlanResult,
  second: PlanResult | null
): PlanResult {
  if (!second) return first;

  return {
    r2ListTruncated: first.r2ListTruncated || second.r2ListTruncated,
    r2ListFailed: first.r2ListFailed || second.r2ListFailed,
    r2ListError:
      first.r2ListError ??
      (second.r2ListError
        ? `private bucket: ${second.r2ListError}`
        : undefined),
    healthyCount: first.healthyCount + second.healthyCount,
    orphanInDb: [...first.orphanInDb, ...second.orphanInDb],
    expiredPending: {
      total: first.expiredPending.total + second.expiredPending.total,
      deleted: first.expiredPending.deleted + second.expiredPending.deleted,
      racedSkipped:
        first.expiredPending.racedSkipped + second.expiredPending.racedSkipped,
      deferred: first.expiredPending.deferred + second.expiredPending.deferred
    },
    orphanInR2: {
      total: first.orphanInR2.total + second.orphanInR2.total,
      eligible: first.orphanInR2.eligible + second.orphanInR2.eligible,
      deleted: first.orphanInR2.deleted + second.orphanInR2.deleted,
      raceAverted: first.orphanInR2.raceAverted + second.orphanInR2.raceAverted,
      heldByPurgeGrace:
        first.orphanInR2.heldByPurgeGrace + second.orphanInR2.heldByPurgeGrace,
      deferred: first.orphanInR2.deferred + second.orphanInR2.deferred,
      reported: [
        ...first.orphanInR2.reported,
        ...second.orphanInR2.reported
      ].slice(0, REPORTED_ORPHAN_IN_R2_LIMIT)
    }
  };
}

/**
 * Reconciles ONE tenant's news media DB metadata against its R2 buckets.
 * Read-only (categorization + reporting) when `options.dryRun` is `true`;
 * otherwise performs the bounded cleanup described in this file's header. Never
 * throws for a provider-side failure (see header) — a database-side failure (a
 * real bug, connection loss mid-transaction, etc.) DOES propagate, same as every
 * other `withTenant`-based job in this repo.
 *
 * ## Two buckets (ADR-0186 section 8, slice S3)
 *
 * PUBLIC rows are reconciled against the public bucket with `r2Client`. PRIVATE
 * rows are reconciled against the private bucket with
 * `options.privateStorage.client` — and ONLY when that is given AND the row was
 * recorded against that very bucket. Otherwise a private row is SKIPPED and
 * counted (`privateRowsSkipped`): it is never reconciled, never expired, never
 * deleted through the public client, and no object is listed in a bucket the job
 * was not handed. The listing for each bucket is its own, so one bucket's outage
 * (`r2ListFailed`) does not stop the other's pass.
 */
export async function reconcileNewsMediaForTenant(
  sql: Bun.SQL,
  tenantId: string,
  config: NewsMediaR2Config,
  r2Client: NewsMediaR2Client,
  options: NewsMediaReconciliationOptions = {}
): Promise<NewsMediaTenantReconciliationResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const privateStorage = options.privateStorage ?? null;

  const snapshotRows = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => fetchNewsMediaObjectsForReconciliation(tx, tenantId),
    { workClass: "maintenance" }
  );
  const dbSnapshotTruncated =
    snapshotRows.length >= NEWS_MEDIA_RECONCILIATION_SNAPSHOT_LIMIT;

  const publicRows = snapshotRows.filter((row) => row.visibility === "public");
  const privateRows = snapshotRows.filter(
    (row) => row.visibility === "private"
  );
  // Only the rows of the bucket we were handed. A private row recorded against
  // any other bucket is not this client's to touch (it would list, expire or
  // delete in the wrong bucket).
  const privateRowsInScope = privateStorage
    ? privateRows.filter((row) => row.bucketName === privateStorage.bucket)
    : [];
  const privateRowsSkipped = privateRows.length - privateRowsInScope.length;
  // A Set: the skipped keys are computed below with one membership test per row.
  const inScope = new Set(privateRowsInScope);

  const publicResult = await reconcileBucket(
    sql,
    tenantId,
    config,
    publicRows,
    privateRows.map((row) => row.objectKey),
    r2Client,
    now,
    dryRun,
    options
  );

  const privateResult = privateStorage
    ? await reconcileBucket(
        sql,
        tenantId,
        config,
        privateRowsInScope,
        // Every key the private pass must not treat as an orphan: the public
        // rows, and the private rows it skips for a bucket mismatch.
        [
          ...publicRows.map((row) => row.objectKey),
          ...privateRows
            .filter((row) => !inScope.has(row))
            .map((row) => row.objectKey)
        ],
        privateStorage.client,
        now,
        dryRun,
        options
      )
    : null;

  return {
    tenantId,
    dryRun,
    dbSnapshotTruncated,
    privateRowsSkipped,
    ...mergePlanResults(publicResult, privateResult)
  };
}

export type NewsMediaReconciliationTotals = {
  tenantsChecked: number;
  tenantsWithR2ListFailure: number;
  tenantsWithTruncatedSnapshot: number;
  /** ADR-0186: private rows left out of this run's reconciliation (see `privateRowsSkipped`). */
  privateRowsSkipped: number;
  healthy: number;
  orphanInDb: number;
  expiredPendingTotal: number;
  expiredPendingDeleted: number;
  expiredPendingRacedSkipped: number;
  expiredPendingDeferred: number;
  orphanInR2Total: number;
  orphanInR2Eligible: number;
  orphanInR2Deleted: number;
  orphanInR2RaceAverted: number;
  orphanInR2HeldByPurgeGrace: number;
  orphanInR2Deferred: number;
};

export type NewsMediaReconciliationSummary = {
  totals: NewsMediaReconciliationTotals;
  tenantResults: NewsMediaTenantReconciliationResult[];
  /** `true` if `signal` aborted before every active tenant was processed — the remaining tenants get a fresh attempt on the NEXT scheduled run, same "cooperative, bounded" cancellation model as `iterateTenantsInBatches`. */
  aborted: boolean;
};

function emptyTotals(): NewsMediaReconciliationTotals {
  return {
    tenantsChecked: 0,
    tenantsWithR2ListFailure: 0,
    tenantsWithTruncatedSnapshot: 0,
    privateRowsSkipped: 0,
    healthy: 0,
    orphanInDb: 0,
    expiredPendingTotal: 0,
    expiredPendingDeleted: 0,
    expiredPendingRacedSkipped: 0,
    expiredPendingDeferred: 0,
    orphanInR2Total: 0,
    orphanInR2Eligible: 0,
    orphanInR2Deleted: 0,
    orphanInR2RaceAverted: 0,
    orphanInR2HeldByPurgeGrace: 0,
    orphanInR2Deferred: 0
  };
}

/**
 * Reconciles EVERY active tenant, one at a time (never more than one
 * tenant's worth of R2 listing/cleanup in flight at once — same "bounded,
 * sequential" shape `iterateTenantsInBatches` uses elsewhere). A single
 * tenant's R2 outage (`r2ListFailed`) is recorded in that tenant's own
 * result and in `totals.tenantsWithR2ListFailure`, but never stops the loop
 * — every other tenant still gets processed this run.
 */
export async function reconcileNewsMediaForAllTenants(
  sql: Bun.SQL,
  config: NewsMediaR2Config,
  r2Client: NewsMediaR2Client,
  options: NewsMediaReconciliationOptions = {}
): Promise<NewsMediaReconciliationSummary> {
  const tenants = await fetchActiveTenants(sql);
  const totals = emptyTotals();
  const tenantResults: NewsMediaTenantReconciliationResult[] = [];
  let aborted = false;

  for (const tenant of tenants) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }

    const result = await reconcileNewsMediaForTenant(
      sql,
      tenant.id,
      config,
      r2Client,
      options
    );

    tenantResults.push(result);

    totals.tenantsChecked += 1;
    if (result.r2ListFailed) totals.tenantsWithR2ListFailure += 1;
    if (result.dbSnapshotTruncated) totals.tenantsWithTruncatedSnapshot += 1;
    totals.privateRowsSkipped += result.privateRowsSkipped;
    totals.healthy += result.healthyCount;
    totals.orphanInDb += result.orphanInDb.length;
    totals.expiredPendingTotal += result.expiredPending.total;
    totals.expiredPendingDeleted += result.expiredPending.deleted;
    totals.expiredPendingRacedSkipped += result.expiredPending.racedSkipped;
    totals.expiredPendingDeferred += result.expiredPending.deferred;
    totals.orphanInR2Total += result.orphanInR2.total;
    totals.orphanInR2Eligible += result.orphanInR2.eligible;
    totals.orphanInR2Deleted += result.orphanInR2.deleted;
    totals.orphanInR2RaceAverted += result.orphanInR2.raceAverted;
    totals.orphanInR2HeldByPurgeGrace += result.orphanInR2.heldByPurgeGrace;
    totals.orphanInR2Deferred += result.orphanInR2.deferred;
  }

  return { totals, tenantResults, aborted };
}
