/**
 * crm-leads-retention-sweep.ts — `bun run crm-leads:retention:sweep`.
 *
 * Issue #1682, ADR-0189 (owner decisions of 6 and 8 December 2026). Scheduled
 * worker entrypoint for `runLeadRetention`
 * (`src/modules/crm-leads/application/lead-retention-job.ts`), built on the
 * shared worker runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry), not exposed over HTTP.
 *
 * THIS JOB WRITES, without a checker, and IRREVERSIBLY: it anonymises an
 * unconverted lead with no stage change for 12 months and a lost/disqualified
 * lead 6 months after it closed, and erases the free text of a converted lead 90
 * days after it converted. It runs as `awcms_worker`, which writes NO lead
 * table (it reads only the central ADR-0187 O2 column grants): the one thing it can do is call two narrow
 * SECURITY DEFINER functions (sql/981), whose owner role is floored by
 * RESTRICTIVE policies in the database. A legal hold pauses it.
 *
 * `--dry-run`: counts what a real run would reach, per tenant, and mutates
 * nothing. READ THE COUNTS BEFORE THE FIRST REAL RUN: the clock is a fact set
 * long ago, so a backlog older than the windows is due on the first pass.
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
import { runLeadRetention } from "../src/modules/crm-leads/application/lead-retention-job";

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "crm-leads:retention:sweep",
        description:
          "Anonymises leads past their retention window (unconverted 12 months without a stage change, lost/disqualified 6 months after closing) and erases the free text of converted leads 90 days after conversion (ADR-0153 O4, epic F0). Autonomous by owner decision; a legal hold pauses it.",
        handler: async (ctx) => {
          const sweep = await runLeadRetention(sql, ctx);
          const hitPassLimit = sweep.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = sweep.failedTenants.length > 0;

          console.log(
            `crm-leads:retention:sweep complete — correlationId=${ctx.correlationId} ` +
              `tenants=${sweep.tenantsChecked} leadsAnonymized=${sweep.leadsAnonymized} convertedTextsErased=${sweep.convertedTextsErased} mergedAnonymized=${sweep.mergedAnonymized} convertedIdentitiesErased=${sweep.convertedIdentitiesErased}` +
              (ctx.dryRun
                ? " (dry-run: nothing was written" +
                  (sweep.tenantsCountCapped.length > 0
                    ? `; ${sweep.tenantsCountCapped.length} tenant(s) hit the per-tenant counting cap, so the count is a lower bound`
                    : "") +
                  ")"
                : "") +
              (sweep.tenantsHeld.length > 0
                ? ` (NOTE: ${sweep.tenantsHeld.length} tenant(s) are paused by a legal hold, so their count is 0 by the hold, not because nothing is due)`
                : "") +
              (hitPassLimit
                ? ` (WARNING: ${sweep.tenantsHitPassLimit.length} tenant(s) still had leads due after the pass-count safety bound)`
                : "")
          );

          return {
            // An aborted or incomplete run is PARTIAL, not success: the leads it
            // did not reach are still waiting.
            status:
              hasFailedTenants || hitPassLimit || sweep.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: sweep.tenantsChecked,
              leadsAnonymized: sweep.leadsAnonymized,
              convertedTextsErased: sweep.convertedTextsErased,
              mergedAnonymized: sweep.mergedAnonymized,
              convertedIdentitiesErased: sweep.convertedIdentitiesErased,
              tenantsHeld: sweep.tenantsHeld.length,
              tenantsHitPassLimit: sweep.tenantsHitPassLimit.length,
              failedTenants: sweep.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${sweep.failedTenants.map((f) => f.tenantId).join(", ")}`
              : hitPassLimit
                ? `Leads still due after the pass bound for: ${sweep.tenantsHitPassLimit.join(", ")}`
                : sweep.aborted
                  ? "Cancelled before every tenant was visited; the remaining leads are unknown."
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
