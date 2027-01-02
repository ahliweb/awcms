/**
 * hr-payroll-payout-accounts-purge.ts — `bun run hr-payroll:payout-accounts:purge`.
 *
 * Issue #959 (owner decision of 31 December 2026). Scheduled worker entrypoint
 * for `runPayoutAccountPurge`
 * (`src/modules/hr-payroll/application/hr-payroll-payout-retention-job.ts`),
 * built on the shared worker runner, not exposed over HTTP.
 *
 * THIS JOB DELETES, IRREVERSIBLY: the retired payout accounts that never paid
 * anybody, 180 days after they were retired. It runs as `awcms_worker`, which
 * holds nothing on the table and may only execute one function that answers with
 * a count (`sql/1600`).
 *
 * Like every background path of a payroll module it asks the DPIA addendum gate
 * first (Issue #1449): while the deployment records no approved addendum, payroll
 * is switched off and this job reads and deletes nothing.
 *
 * `--dry-run`: counts per tenant and changes nothing. Read it before the first
 * real run. A legal hold or a processing restriction also makes the count 0.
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
  type JobContext,
  type JobHandlerResult
} from "../src/lib/jobs/job-runner";
import { evaluatePayrollAddendumRequirement } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { runPayoutAccountPurge } from "../src/modules/hr-payroll/application/hr-payroll-payout-retention-job";

/**
 * The handler of the job. While the deployment records no approved DPIA addendum
 * payroll is switched off: the result says that the run was skipped, and `sql` is
 * not touched.
 */
export async function purgeRetiredPayoutAccounts(
  sql: Bun.SQL,
  ctx: JobContext,
  env: NodeJS.ProcessEnv
): Promise<JobHandlerResult> {
  if (evaluatePayrollAddendumRequirement("hr_payroll", env) !== null) {
    const skipped =
      "SKIPPED: payroll is switched off (no approved DPIA addendum is recorded); nothing was read or deleted";

    console.log(
      `hr-payroll:payout-accounts:purge — correlationId=${ctx.correlationId} ${skipped}`
    );

    return {
      status: "success",
      itemCounts: {
        skipped: 1,
        tenantsChecked: 0,
        accounts: 0,
        tenantsHitPassLimit: 0,
        failedTenants: 0
      },
      detail: skipped
    };
  }

  const purge = await runPayoutAccountPurge(sql, ctx);
  const hitPassLimit = purge.tenantsHitPassLimit.length > 0;
  const hasFailedTenants = purge.failedTenants.length > 0;

  console.log(
    `hr-payroll:payout-accounts:purge complete — correlationId=${ctx.correlationId} ` +
      `tenants=${purge.tenantsChecked} accounts=${purge.accounts}` +
      (ctx.dryRun
        ? " (dry-run: nothing was written" +
          (purge.tenantsCountCapped.length > 0
            ? `; ${purge.tenantsCountCapped.length} tenant(s) hit the counting cap, so the count is a lower bound`
            : "") +
          ")"
        : "") +
      (hitPassLimit
        ? ` (WARNING: ${purge.tenantsHitPassLimit.length} tenant(s) still had accounts due after the pass bound)`
        : "")
  );

  return {
    status:
      hasFailedTenants || hitPassLimit || purge.aborted ? "partial" : "success",
    itemCounts: {
      tenantsChecked: purge.tenantsChecked,
      accounts: purge.accounts,
      tenantsHitPassLimit: purge.tenantsHitPassLimit.length,
      failedTenants: purge.failedTenants.length
    },
    detail: hasFailedTenants
      ? `Tenant pass FAILED (error class logged, no message) for: ${purge.failedTenants.map((f) => f.tenantId).join(", ")}`
      : hitPassLimit
        ? `Accounts still due after the pass bound for: ${purge.tenantsHitPassLimit.join(", ")}`
        : purge.aborted
          ? "Cancelled before every tenant was visited."
          : undefined
  };
}

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "hr-payroll:payout-accounts:purge",
        description:
          "Deletes the retired payout accounts that never paid anybody, 180 days after they were retired (Issue #959). A legal hold or a processing restriction holds them.",
        handler: (ctx) => purgeRetiredPayoutAccounts(sql, ctx, process.env)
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
