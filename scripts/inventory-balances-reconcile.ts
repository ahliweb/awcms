/**
 * inventory-balances-reconcile.ts -- `bun run inventory:balances:reconcile`.
 *
 * Issue #2098, ADR-0126 (owner decision of 2026-12-16 on
 * `docs/research/inventory-reconcile-cost-2026-12-16.md`). Scheduled worker
 * entrypoint for `runInventoryReconciliation`
 * (`src/modules/inventory/application/inventory-reconcile-job.ts`), built on
 * the shared worker runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry). Not exposed over HTTP.
 *
 * For every active tenant it proves `balance.on_hand == SUM(quantity_delta)` one
 * stock location at a time, least recently verified first, and stores the
 * verdict per location (`awcms_inventory_reconciliation_verdicts`), which
 * `GET /api/v1/inventory/balances/reconciliation/verdicts` serves with its age.
 * It changes nothing else: the ledger is append-only and this job only reads
 * it, and drift is reported, never repaired (the repair is the audited
 * `POST /api/v1/inventory/balances/rebuild`).
 *
 * Runs as `awcms_worker` under a per-tenant context. The worker holds NO
 * privilege on the inventory tables: both steps go through narrow SECURITY
 * DEFINER functions (`sql/950`, the sql/200 pattern) that compute every stored
 * figure from the ledger themselves.
 *
 * `--dry-run` proves each location exactly as a real run does (read-only) and
 * reports the counts, but stores no verdict. Statement timeout: each location is
 * its own statement under the usual `DATABASE_STATEMENT_TIMEOUT_MS`; a location
 * that exceeds it is reported as a failed slice and the run carries on.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry
} from "../src/lib/jobs/job-runner";
import { runInventoryReconciliation } from "../src/modules/inventory/application/inventory-reconcile-job";

async function main() {
  // Connects as the least-privilege worker role when configured, falling back to
  // DATABASE_URL otherwise (the same posture as every other scheduled job).
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "inventory:balances:reconcile",
        description:
          "Proves every stock balance equals the sum of its ledger movements, one stock location at a time (least recently verified first), and stores the verdict per location. Read-only against the ledger; drift is recorded, never repaired.",
        handler: async (ctx) => {
          const run = await runInventoryReconciliation(sql, ctx);
          const hasFailures =
            run.failedSlices.length > 0 || run.failedTenants.length > 0;
          const hitPassLimit = run.tenantsHitPassLimit.length > 0;

          console.log(
            `inventory:balances:reconcile complete -- correlationId=${ctx.correlationId} ` +
              `tenants=${run.tenantsChecked} locations=${run.locationsChecked} ` +
              `consistent=${run.locationsConsistent} withDrift=${run.locationsWithDrift} ` +
              `driftKeys=${run.driftKeys} negativeUnderForbid=${run.negativeUnderForbid} ` +
              `failedSlices=${run.failedSlices.length}` +
              (ctx.dryRun ? " (dry-run: no verdict was stored)" : "") +
              (hitPassLimit
                ? ` (WARNING: ${run.tenantsHitPassLimit.length} tenant(s) hit the per-run location bound; the next run continues with the stalest verdicts)`
                : "")
          );

          return {
            // Drift is a finding, not a failure. PARTIAL means the run did not
            // finish its work: a slice or tenant failed, the bound was hit, or
            // it was cancelled.
            status:
              hasFailures || hitPassLimit || run.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: run.tenantsChecked,
              locationsChecked: run.locationsChecked,
              locationsConsistent: run.locationsConsistent,
              locationsWithDrift: run.locationsWithDrift,
              locationsSuperseded: run.locationsSuperseded,
              driftKeys: run.driftKeys,
              negativeUnderForbid: run.negativeUnderForbid,
              failedSlices: run.failedSlices.length,
              failedTenants: run.failedTenants.length,
              tenantsHitPassLimit: run.tenantsHitPassLimit.length
            },
            detail: hasFailures
              ? `Slice/tenant FAILED (error class logged, no message): ${[
                  ...run.failedSlices.map(
                    (f) => `${f.tenantId}/${f.locationId}`
                  ),
                  ...run.failedTenants.map((f) => f.tenantId)
                ].join(", ")}`
              : hitPassLimit
                ? `Per-run location bound hit for: ${run.tenantsHitPassLimit.join(", ")}`
                : run.aborted
                  ? "Cancelled before every tenant was visited; the remaining locations keep their previous verdict."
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
