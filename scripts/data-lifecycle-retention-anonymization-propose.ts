/**
 * data-lifecycle-retention-anonymization-propose.ts — `bun run
 * data-lifecycle:retention-anonymization:propose`.
 *
 * Issue #1834, epic #1397 (owner decision of 6 December 2026, class "Identitas &
 * akun": anonymise an account 90 days after it is deactivated). Scheduled worker
 * entrypoint for `runRetentionAnonymizationProposals`
 * (`src/modules/data-lifecycle/application/retention-anonymization-job.ts`),
 * built on the shared worker runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry), not exposed over HTTP.
 *
 * THIS JOB ERASES NOTHING. It opens `pending_approval` erasure requests (origin
 * `retention_sweep`) and a human checker decides each one through the ordinary
 * `POST /api/v1/data-lifecycle/subject-requests/{id}/decide` (ADR-0094 Decision
 * 3). It runs as `awcms_worker`, which can neither write the membership, identity or
 * profile tables nor insert into the request ledger: the one thing it can do is call
 * two narrow SECURITY DEFINER functions (sql/881).
 *
 * `--dry-run`: lists how many accounts a real run would propose for, per tenant,
 * and mutates nothing.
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
import { runRetentionAnonymizationProposals } from "../src/modules/data-lifecycle/application/retention-anonymization-job";

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "data-lifecycle:retention-anonymization:propose",
        description:
          "Opens a pending_approval erasure request for each account inactive for more than 90 days (class 'Identitas & akun'); a human checker decides each one. Erases nothing.",
        handler: async (ctx) => {
          const sweep = await runRetentionAnonymizationProposals(sql, ctx);
          const hitPassLimit = sweep.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = sweep.failedTenants.length > 0;

          console.log(
            `data-lifecycle:retention-anonymization:propose complete — correlationId=${ctx.correlationId} ` +
              `tenants=${sweep.tenantsChecked} proposals=${sweep.proposalsOpened}` +
              (ctx.dryRun
                ? " (dry-run: nothing was opened" +
                  (sweep.tenantsCountCapped.length > 0
                    ? `; ${sweep.tenantsCountCapped.length} tenant(s) hit the per-tenant listing cap, so the count is a lower bound`
                    : "") +
                  ")"
                : "") +
              (hitPassLimit
                ? ` (WARNING: ${sweep.tenantsHitPassLimit.length} tenant(s) still had accounts due after the pass-count safety bound)`
                : "")
          );

          return {
            // An aborted or incomplete run is PARTIAL, not success: the accounts
            // it did not reach are still waiting for a request to be opened.
            status:
              hasFailedTenants || hitPassLimit || sweep.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: sweep.tenantsChecked,
              proposalsOpened: sweep.proposalsOpened,
              tenantsHitPassLimit: sweep.tenantsHitPassLimit.length,
              failedTenants: sweep.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${sweep.failedTenants.map((f) => f.tenantId).join(", ")}`
              : hitPassLimit
                ? `Accounts still due after the pass bound for: ${sweep.tenantsHitPassLimit.join(", ")}`
                : sweep.aborted
                  ? "Cancelled before every tenant was visited; the remaining accounts are unknown."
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
