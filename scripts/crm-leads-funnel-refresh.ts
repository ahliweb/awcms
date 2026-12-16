/**
 * crm-leads-funnel-refresh.ts — `bun run crm-leads:funnel:refresh`.
 *
 * Issue #1681, ADR-0194 (owner decisions of 16 December 2026). Scheduled worker
 * entrypoint for `runLeadFunnelRefresh`
 * (`src/modules/crm-leads/application/lead-funnel.ts`), built on the shared
 * worker runner (advisory lock, timeout, SIGTERM/SIGINT-aware cancellation, JSON
 * telemetry), not exposed over HTTP.
 *
 * It refreshes the lead funnel projection (aggregate counts of the append-only
 * transitions per pipeline revision, business-zone day, kind and target
 * category, stamped with the definition version) for every active tenant. It
 * runs as `awcms_worker`, which holds NO privilege on the projection or the
 * transition tables: the one thing it can do is call the SECURITY DEFINER
 * function `awcms_crm_lead_funnel_refresh` (sql/953).
 *
 * `--dry-run`: performs the same refresh and ROLLS IT BACK, so the counts are
 * exactly what a real run would write and nothing is written.
 * `--rebuild`: recomputes every tenant from the transition table (the same
 * figures an incremental run converges to; the way to repair a projection).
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
import { runLeadFunnelRefresh } from "../src/modules/crm-leads/application/lead-funnel";

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));
  const rebuild = process.argv.includes("--rebuild");

  try {
    const result = await runJob(
      {
        name: "crm-leads:funnel:refresh",
        description:
          "Refreshes the lead funnel reporting projection (transition counts per pipeline revision, business-zone day, kind and target category, with the definition version) for every active tenant (ADR-0153 T-R1, ADR-0194). Aggregates only.",
        handler: async (ctx) => {
          const refresh = await runLeadFunnelRefresh(sql, ctx, { rebuild });
          const hasFailedTenants = refresh.failedTenants.length > 0;

          console.log(
            `crm-leads:funnel:refresh complete — correlationId=${ctx.correlationId} ` +
              `tenants=${refresh.tenantsChecked} rebuilt=${refresh.rebuilt} incremental=${refresh.incremental} buckets=${refresh.buckets}` +
              (ctx.dryRun ? " (dry-run: rolled back, nothing was written)" : "")
          );

          return {
            // A tenant that failed, or a cancelled run, left some projections
            // behind: PARTIAL, not success.
            status: hasFailedTenants || refresh.aborted ? "partial" : "success",
            itemCounts: {
              tenantsChecked: refresh.tenantsChecked,
              rebuilt: refresh.rebuilt,
              incremental: refresh.incremental,
              buckets: refresh.buckets,
              failedTenants: refresh.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${refresh.failedTenants.map((f) => f.tenantId).join(", ")}`
              : refresh.aborted
                ? "Cancelled before every tenant was visited; the remaining projections were not refreshed."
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
