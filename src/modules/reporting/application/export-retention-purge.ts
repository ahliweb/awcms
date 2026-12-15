/**
 * Retention of expired export runs AND their artifact files (Issue #1969,
 * finding B-PERF-04). This module's registered "delegated" adopter for the
 * `reporting.export_runs` descriptor in `../module.ts`.
 *
 * ## The rule (written twice)
 *
 * A run whose `expires_at` passed more than `EXPORT_RETENTION_GRACE_DAYS` day
 * ago is due: its artifact file is deleted, then its row. The same predicate is
 * the DELETE's own `WHERE` here and a RESTRICTIVE `FOR DELETE TO awcms_worker`
 * policy in the database (`sql/191`), so a wrong predicate in this file removes
 * less, never more. A run with a NULL `expires_at` (every failed run) is never
 * due: a NULL comparison is not true.
 *
 * ## The order is file first, then row, and why
 *
 * The row holds the ONLY pointer to the file (`storage_path`). Deleting the row
 * first and dying before the file would leave an artifact nobody can ever find
 * again, holding a tenant's data, which is the defect this issue exists to
 * close. File first leaves the harmless inverse: a row pointing at a missing
 * file. The next pass selects the same row (it is still due), finds the file
 * `already_gone` (a success, not an error) and deletes the row. Nothing is
 * ever lost twice and nothing needs a repair step.
 *
 * ## Why three steps and not one transaction
 *
 * File deletion is I/O outside the database, so it never runs inside a
 * transaction (same rule as the provider boundary the writer follows). Pass:
 *
 *   1. transaction: legal-hold check, then SELECT the due rows (bounded,
 *      oldest first);
 *   2. no transaction: delete each file;
 *   3. transaction: DELETE exactly the rows whose file is gone, re-asserting
 *      the predicate and the legal hold, then one audit event.
 *
 * A row whose file could NOT be removed (a refused path, a directory, a
 * permission error) is left in place and counted, never dropped: deleting it
 * would orphan the file. The job reports it and exits `partial`.
 *
 * ## A legal hold placed between steps 1 and 3
 *
 * Step 3 asks again, so the row survives a hold taken after step 1. The file
 * of that pass is already gone by then: the hold is checked milliseconds before
 * the file is removed, not atomically with it, and no transaction can span the
 * filesystem. The row (the manifest and checksum evidence) is what the hold
 * keeps.
 *
 * ## Clock
 *
 * Every age is measured against the DATABASE clock (`now()` in the statement),
 * the same clock the `sql/191` floor compares with; a cutoff computed from a JS
 * `Date` would test the skew between two clocks instead of the rule. The
 * one-day grace is what absorbs the skew between that clock and the JS clock
 * that wrote `expires_at` and that the download route compares with.
 *
 * ## Tenants
 *
 * Purges the ONE tenant it is given; which tenants to visit is the job's
 * business (`scripts/reporting-exports-purge.ts`).
 */
import { errorClassOf } from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import {
  removeLocalExportArtifact,
  type RemoveLocalExportArtifactResult
} from "../infrastructure/local-export-adapter";
import { REPORTING_EXPORT_RUNS_LIFECYCLE_KEY } from "../module";

/**
 * Days AFTER `expires_at` that a run becomes due. NOT configurable: it is the
 * value of the database floor in `sql/191` and the descriptor's
 * `retentionMinDays`, so a longer window is a code change and a shorter one is
 * refused by the database.
 */
export const EXPORT_RETENTION_GRACE_DAYS = 1;
export const EXPORT_RETENTION_PURGE_BATCH_LIMIT = 1000;

const MODULE_KEY = "reporting";

/** Removes one artifact file. A test seam; the job passes the real one. */
export type ExportArtifactRemover = (
  tenantId: string,
  storagePath: string
) => Promise<RemoveLocalExportArtifactResult>;

export type PurgeExpiredExportsOptions = {
  /** `REPORTING_EXPORT_ROOT_PATH`, resolved by the caller. */
  rootPath: string;
  batchLimit?: number;
  correlationId?: string;
  /** Defaults to the containment-checked local remover under `rootPath`. */
  removeArtifact?: ExportArtifactRemover;
};

export type PurgeExpiredExportsResult = {
  /** Rows deleted by this pass. */
  purgedRows: number;
  /** Files deleted by this pass (a subset of `purgedRows`: the rest had no file or it was already gone). */
  artifactsRemoved: number;
  /** Due rows left in place because their file could not be removed. */
  artifactFailures: number;
  /** `true` when a legal hold stopped the table: nothing was read or deleted. */
  skippedForLegalHold: boolean;
};

type DueRow = { id: string; storage_path: string | null };
type IdRow = { id: string };
type CountRow = { total: number };

/** Clamped to something one pass can hold; the default is 1000. */
function resolveBatchLimit(options: { batchLimit?: number }): number {
  const requested = options.batchLimit ?? EXPORT_RETENTION_PURGE_BATCH_LIMIT;

  return Math.max(1, Math.min(requested, EXPORT_RETENTION_PURGE_BATCH_LIMIT));
}

/** One bounded pass over one tenant's due export runs. See the header. */
export async function purgeExpiredExportRuns(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeExpiredExportsOptions
): Promise<PurgeExpiredExportsResult> {
  const batchLimit = resolveBatchLimit(options);
  const removeArtifact: ExportArtifactRemover =
    options.removeArtifact ??
    ((tenant, storagePath) =>
      removeLocalExportArtifact(options.rootPath, tenant, storagePath));

  // 1. Which rows are due. Read-only; the hold is asked in the same transaction.
  const due = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
        )
      ) {
        return null;
      }

      return (await tx`
        SELECT id, storage_path
        FROM awcms_reporting_export_runs
        WHERE tenant_id = ${tenantId}
          AND expires_at < now() - make_interval(days => ${EXPORT_RETENTION_GRACE_DAYS})
        ORDER BY expires_at ASC
        LIMIT ${batchLimit}
      `) as DueRow[];
    },
    { workClass: "maintenance" }
  );

  if (due === null) {
    return {
      purgedRows: 0,
      artifactsRemoved: 0,
      artifactFailures: 0,
      skippedForLegalHold: true
    };
  }

  // 2. The files, outside any transaction. A row leaves this loop in
  // `goneIds` only when its file is certainly not there any more.
  const goneIds: string[] = [];
  let artifactsRemoved = 0;
  let artifactFailures = 0;

  for (const row of due) {
    if (!row.storage_path) {
      goneIds.push(row.id);
      continue;
    }

    try {
      const outcome = await removeArtifact(tenantId, row.storage_path);

      if (outcome === "removed") artifactsRemoved += 1;
      goneIds.push(row.id);
    } catch (error) {
      // The row stays: deleting it would orphan the file. Class only, never
      // the message (it carries the path).
      artifactFailures += 1;
      log("error", "reporting.export_purge.artifact_failed", {
        moduleKey: MODULE_KEY,
        tenantId,
        exportRunId: row.id,
        errorClass: errorClassOf(error)
      });
    }
  }

  if (goneIds.length === 0) {
    return {
      purgedRows: 0,
      artifactsRemoved,
      artifactFailures,
      skippedForLegalHold: false
    };
  }

  // 3. The rows whose file is gone, predicate and hold asserted again.
  const purgedRows = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
        )
      ) {
        return 0;
      }

      const deleted = (await tx`
        DELETE FROM awcms_reporting_export_runs
        WHERE tenant_id = ${tenantId}
          AND id = ANY(${tx.array(goneIds, "text")}::uuid[])
          AND expires_at < now() - make_interval(days => ${EXPORT_RETENTION_GRACE_DAYS})
        RETURNING id
      `) as IdRow[];

      if (deleted.length > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: MODULE_KEY,
          action: "purge",
          resourceType: "export_run",
          severity: "info",
          message: `Export retention purge removed ${deleted.length} expired run(s) and ${artifactsRemoved} artifact file(s).`,
          attributes: {
            purgedRows: deleted.length,
            artifactsRemoved,
            artifactFailures,
            graceDays: EXPORT_RETENTION_GRACE_DAYS,
            ...(options.correlationId
              ? { correlationId: options.correlationId }
              : {})
          }
        });
      }

      return deleted.length;
    },
    { workClass: "maintenance" }
  );

  return {
    purgedRows,
    artifactsRemoved,
    artifactFailures,
    skippedForLegalHold: false
  };
}

/**
 * What a real pass would delete from one tenant right now, with the same
 * predicate and the same legal-hold question, changing nothing (`--dry-run`).
 * Restated rather than shared with the statements above:
 * `tests/reporting-export-retention.test.ts` pins the pair against each other.
 */
export async function previewExpiredExportRuns(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<{ dueRows: number; skippedForLegalHold: boolean }> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
        )
      ) {
        return { dueRows: 0, skippedForLegalHold: true };
      }

      const rows = (await tx`
        SELECT count(*)::int AS total
        FROM awcms_reporting_export_runs
        WHERE tenant_id = ${tenantId}
          AND expires_at < now() - make_interval(days => ${EXPORT_RETENTION_GRACE_DAYS})
      `) as CountRow[];

      return { dueRows: rows[0]?.total ?? 0, skippedForLegalHold: false };
    },
    { workClass: "maintenance" }
  );
}
