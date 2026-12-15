/**
 * reporting-exports-purge.ts — `bun run reporting:exports:purge`.
 *
 * Issue #1969 (finding B-PERF-04). Scheduled worker entrypoint for
 * `purgeExpiredExportRuns`
 * (`src/modules/reporting/application/export-retention-purge.ts`): an export
 * run is deleted, artifact file first and row second, once its `expires_at` is
 * more than one day past. Until now `expires_at` only refused a download, so
 * files and rows grew without bound and an expired file kept the tenant's data
 * on disk.
 *
 * ## Which tenants
 *
 * EVERY tenant, whatever its `status` (the `status = 'active'` filter that some
 * older jobs carry is Issue #1939 and is deliberately not copied). A tenant
 * under a legal hold (tenant-wide or on `reporting.export_runs`) is skipped by
 * the shared guard.
 *
 * ## Where it must run
 *
 * On the host that holds `REPORTING_EXPORT_ROOT_PATH`, with the same value and
 * working directory `reporting:exports:dispatch` used (a relative root is
 * resolved against the working directory). A stored path outside
 * `<root>/<tenantId>/` is refused and its row left in place: it makes the run
 * `partial` and the exit code non-zero instead of deleting a row whose file it
 * could not touch.
 *
 * ## Failure isolation
 *
 * One tenant's failure does not stop the tenants after it
 * (`iterateTenantsInBatches`, error class only). A tenant whose files could not
 * all be removed, one that threw, and one that hit the pass cap with work left
 * each make the run `partial`.
 *
 * Built on the shared job runner (`src/lib/jobs/job-runner.ts`): advisory lock,
 * timeout, SIGTERM/SIGINT-aware cancellation, JSON telemetry, exit code. No
 * network, safe in offline/LAN deployments.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry,
  type JobContext
} from "../src/lib/jobs/job-runner";
import {
  errorClassOf,
  iterateTenantsInBatches,
  type TenantBatchFailure,
  type TenantRow
} from "../src/lib/jobs/batching";
import { log } from "../src/lib/logging/logger";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import type { LegalHoldGuardPort } from "../src/modules/_shared/ports/legal-hold-guard-port";
import { resolveExportRootPath } from "../src/modules/reporting/application/export-generation";
import {
  EXPORT_RETENTION_GRACE_DAYS,
  previewExpiredExportRuns,
  purgeExpiredExportRuns,
  type ExportArtifactRemover
} from "../src/modules/reporting/application/export-retention-purge";

/** Every tenant, whatever its status. See the header: no `status` predicate on purpose. */
export async function fetchAllTenants(sql: Bun.SQL): Promise<TenantRow[]> {
  return (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as TenantRow[];
}

export type ExportsPurgeOptions = {
  rootPath?: string;
  /** Per-pass row limit; tests use a tiny value to force several bounded passes. */
  batchLimit?: number;
  /** Pass cap per tenant; tests use a small value to force `partial`. */
  maxPasses?: number;
  /** Test seam: defaults to the shared legal-hold adapter. `main()` never passes it. */
  legalHoldGuard?: LegalHoldGuardPort;
  /** Test seam: defaults to the containment-checked local remover. `main()` never passes it. */
  removeArtifact?: ExportArtifactRemover;
};

export type ExportsPurgeResult = {
  tenantsChecked: number;
  /** Rows deleted (or, in a dry run, rows that are due). */
  runsDeleted: number;
  artifactsRemoved: number;
  /** Due rows left in place because their file could not be removed. */
  artifactFailures: number;
  tenantsHeld: string[];
  /** Tenants whose pass THREW. */
  failed: (TenantBatchFailure & { phase: "purge" | "preview" })[];
  /** Tenants that hit the pass cap with rows still due. The next run continues them. */
  tenantsWithBacklog: string[];
};

export async function runExportsPurge(
  sql: Bun.SQL,
  ctx: Pick<JobContext, "dryRun" | "correlationId"> &
    Partial<Pick<JobContext, "signal">>,
  options: ExportsPurgeOptions = {}
): Promise<ExportsPurgeResult> {
  const tenants = await fetchAllTenants(sql);
  const guard = options.legalHoldGuard ?? legalHoldGuardPortAdapter;
  const rootPath = options.rootPath ?? resolveExportRootPath(process.env);
  const result: ExportsPurgeResult = {
    tenantsChecked: tenants.length,
    runsDeleted: 0,
    artifactsRemoved: 0,
    artifactFailures: 0,
    tenantsHeld: [],
    failed: [],
    tenantsWithBacklog: []
  };

  if (ctx.dryRun) {
    for (const tenant of tenants) {
      if (ctx.signal?.aborted) break;

      try {
        const preview = await previewExpiredExportRuns(sql, tenant.id, guard);

        result.runsDeleted += preview.dueRows;
        if (preview.skippedForLegalHold) result.tenantsHeld.push(tenant.id);
      } catch (error) {
        // tx-swallow-ok: `sql` is the pooled worker client; the preview ran in
        // its own transaction inside `withTenantOrThrow`, which has already
        // rolled back, so the next tenant starts clean.
        const errorClass = errorClassOf(error);

        result.failed.push({
          tenantId: tenant.id,
          errorClass,
          phase: "preview"
        });
        log("error", "reporting.export_purge.preview_failed", {
          tenantId: tenant.id,
          errorClass
        });
      }
    }

    return result;
  }

  const held: string[] = [];
  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const pass = await purgeExpiredExportRuns(sql, tenantId, guard, {
        rootPath,
        batchLimit: options.batchLimit,
        correlationId: ctx.correlationId,
        removeArtifact: options.removeArtifact
      });

      if (pass.skippedForLegalHold && !held.includes(tenantId)) {
        held.push(tenantId);
      }
      result.artifactsRemoved += pass.artifactsRemoved;
      result.artifactFailures += pass.artifactFailures;

      return { count: pass.purgedRows };
    },
    { tenants, signal: ctx.signal, maxPasses: options.maxPasses }
  );

  result.runsDeleted = outcome.totalCount;
  result.tenantsHeld = held;

  for (const failure of outcome.failedTenants) {
    result.failed.push({ ...failure, phase: "purge" });
  }

  for (const [tenantId, tenantOutcome] of outcome.perTenant) {
    if (tenantOutcome.hitPassLimit) result.tenantsWithBacklog.push(tenantId);
  }

  return result;
}

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "reporting:exports:purge",
        description:
          "Deletes expired export artifact files and their run rows (file first, then row) one day after expires_at, for every tenant whatever its status.",
        handler: async (ctx) => {
          const purge = await runExportsPurge(sql, ctx);
          const failed = purge.failed.length > 0;
          const unremoved = purge.artifactFailures > 0;
          const backlog = purge.tenantsWithBacklog.length > 0;

          console.log(
            `reporting:exports:purge ${ctx.dryRun ? "DRY RUN" : "complete"} — ` +
              `correlationId=${ctx.correlationId} graceDays=${EXPORT_RETENTION_GRACE_DAYS} ` +
              `tenants=${purge.tenantsChecked} runs=${purge.runsDeleted} ` +
              `artifacts=${purge.artifactsRemoved} artifactFailures=${purge.artifactFailures} ` +
              `legalHoldSkipped=${purge.tenantsHeld.length}` +
              (ctx.dryRun ? " (dry-run: nothing was deleted)" : "") +
              (failed
                ? ` (FAILED for ${purge.failed.length} tenant pass(es): ${purge.failed
                    .map((f) => f.tenantId)
                    .join(", ")})`
                : "") +
              (unremoved
                ? ` (${purge.artifactFailures} expired run(s) kept because their file could not be removed)`
                : "") +
              (backlog
                ? ` (${purge.tenantsWithBacklog.length} tenant pass(es) hit the pass cap with work remaining; the next run continues them)`
                : "")
          );

          return {
            status: failed || unremoved || backlog ? "partial" : "success",
            itemCounts: {
              tenantsChecked: purge.tenantsChecked,
              runs: purge.runsDeleted,
              artifacts: purge.artifactsRemoved,
              artifactFailures: purge.artifactFailures,
              tenantsHeld: purge.tenantsHeld.length,
              failedPasses: purge.failed.length,
              tenantsWithBacklog: purge.tenantsWithBacklog.length
            },
            detail: failed
              ? `${purge.failed.length} tenant pass(es) failed (error class logged, no message)`
              : unremoved
                ? `${purge.artifactFailures} expired run(s) kept: artifact file not removed`
                : backlog
                  ? `${purge.tenantsWithBacklog.length} tenant pass(es) hit the pass cap with work remaining`
                  : undefined
          };
        }
      },
      { sql, dryRun: cliOptions.dryRun }
    );

    printJobTelemetry(result);
    await writeJobTelemetry(result, cliOptions.jsonOutputPath);

    if (!isJobResultOk(result)) {
      console.error(formatJobOutcomeLine(result));
    }

    applyJobExitCode(result);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
