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
 * ## One transaction per batch (Issue #1938)
 *
 * A file cannot be un-deleted, so the legal hold has to be certain BEFORE the
 * first file goes, and a hold can only be certain if no hold can commit between
 * the check and the removal. One bounded batch therefore runs in ONE
 * transaction that:
 *
 *   1. asks the legal hold guard, which takes the tenant's SHARED retention
 *      lock for the rest of the transaction (`createLegalHold` takes the
 *      EXCLUSIVE form, so it waits for this batch to commit and every later
 *      batch sees the hold);
 *   2. SELECTs the due rows (bounded, oldest first). No `FOR UPDATE`: the
 *      worker role holds SELECT, INSERT and DELETE on the table and no UPDATE
 *      (`FOR UPDATE` needs it), and a row lock buys nothing here, because only this job
 *      deletes these rows (one run per job at a time) and the DELETE below
 *      re-asserts the predicate;
 *   3. deletes each file (I/O inside the transaction, deliberately: it is the
 *      only way the hold check and the irreversible step can be atomic with
 *      respect to a hold; this is local disk, not a provider call);
 *   4. DELETEs exactly the rows whose file is gone, then one audit event, and
 *      commits.
 *
 * The file order (file first, row second) is unchanged and is why the inverse
 * failure is harmless: the row holds the ONLY pointer to the file, so deleting
 * the row first and dying before the file would orphan an artifact nobody can
 * find again.
 *
 * **Accepted edge.** If the transaction rolls back after files were removed (a
 * connection loss, a timeout, the audit insert failing), those rows SURVIVE
 * pointing at missing files. They are already expired, and a download of an
 * expired run is refused, so nothing readable is lost or exposed. The next pass
 * selects the same rows, `removeLocalExportArtifact` answers `already_gone`
 * (ENOENT), which is a success, and deletes the rows. Nothing needs a repair
 * step.
 *
 * A row whose file could NOT be removed (a refused path, a directory, a
 * permission error) is left in place and counted, never dropped: deleting it
 * would orphan the file. The job reports it and exits `partial`.
 *
 * **Worst-case time the transaction (and a waiting hold creator) lasts.** One
 * batch is at most `EXPORT_RETENTION_PURGE_BATCH_LIMIT` (1000) unlinks plus two
 * statements. The role's `idle_in_transaction_session_timeout` is 30 s
 * (`sql/190`) and the file loop is idle time from the database's point of
 * view, so the loop stops taking NEW files once `EXPORT_RETENTION_FILE_BUDGET_MS`
 * (10 s) has passed (the rows of the files already removed are still deleted;
 * the rest wait for the next pass). A hold creator therefore waits at most about
 * that budget plus the statements; if the wait exceeds its statement timeout
 * the hold is NOT created and the failure is visible (retry). A single unlink
 * that blocks for the whole idle timeout (a dead network mount) ends the
 * session and rolls the batch back, which is the accepted edge above.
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

/**
 * How long one batch keeps taking NEW files inside its transaction (Issue
 * #1938). The role's `idle_in_transaction_session_timeout` is 30 s, and file
 * removal is idle time to the database; the budget stays well under it. Measured
 * with a timer signal, not a clock read, so the "database clock only" rule for
 * ages is untouched.
 */
export const EXPORT_RETENTION_FILE_BUDGET_MS = 10_000;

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

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx): Promise<PurgeExpiredExportsResult> => {
      // 1. The hold, under the tenant's SHARED retention lock (the guard takes
      // it). Everything below, the irreversible file removal included, is in
      // THIS transaction, so no hold can commit between this answer and it.
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
        )
      ) {
        return {
          purgedRows: 0,
          artifactsRemoved: 0,
          artifactFailures: 0,
          skippedForLegalHold: true
        };
      }

      // 2. Which rows are due.
      const due = (await tx`
        SELECT id, storage_path
        FROM awcms_reporting_export_runs
        WHERE tenant_id = ${tenantId}
          AND expires_at < now() - make_interval(days => ${EXPORT_RETENTION_GRACE_DAYS})
        ORDER BY expires_at ASC
        LIMIT ${batchLimit}
      `) as DueRow[];

      // 3. The files. A row leaves this loop in `goneIds` only when its file is
      // certainly not there any more (removed, or already gone: ENOENT).
      const goneIds: string[] = [];
      const budget = AbortSignal.timeout(EXPORT_RETENTION_FILE_BUDGET_MS);
      let artifactsRemoved = 0;
      let artifactFailures = 0;

      for (const row of due) {
        // Out of budget: the rest of the batch waits for the next pass.
        if (budget.aborted) break;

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

      // 4. The rows whose file is gone, predicate asserted again.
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

      return {
        purgedRows: deleted.length,
        artifactsRemoved,
        artifactFailures,
        skippedForLegalHold: false
      };
    },
    { workClass: "maintenance" }
  );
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
