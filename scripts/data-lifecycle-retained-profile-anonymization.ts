/**
 * data-lifecycle-retained-profile-anonymization.ts — `bun run
 * data-lifecycle:retained-profile-anonymization:run`.
 *
 * Issue #1843, epic #1397 (owner decision of 7 December 2026, "anonimisasi
 * otonom"). Scheduled worker entrypoint for `runRetainedProfileAnonymization`
 * (`src/modules/data-lifecycle/application/retained-profile-anonymization-job.ts`),
 * built on the shared worker runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry), not exposed over HTTP.
 *
 * THIS JOB WRITES, without a checker, and only this: it overwrites the names of
 * a profile and the five value columns of an identifier that were soft-deleted
 * 90 days ago or more and that no account owns. It runs as `awcms_worker`, which
 * holds NO table privilege for that: the one thing it can do is call two narrow
 * SECURITY DEFINER functions (sql/940), whose owner role is floored by RESTRICTIVE
 * policies in the database.
 *
 * `--dry-run`: counts what a real run would reach, per tenant, and mutates
 * nothing.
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
import { runRetainedProfileAnonymization } from "../src/modules/data-lifecycle/application/retained-profile-anonymization-job";

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "data-lifecycle:retained-profile-anonymization:run",
        description:
          "Anonymises profiles and identifiers that no account owns and that were soft-deleted for more than 90 days (class 'Identitas & akun', epic #1397). Autonomous by owner decision; a legal hold pauses it.",
        handler: async (ctx) => {
          const sweep = await runRetainedProfileAnonymization(sql, ctx);
          const hitPassLimit = sweep.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = sweep.failedTenants.length > 0;

          console.log(
            `data-lifecycle:retained-profile-anonymization:run complete — correlationId=${ctx.correlationId} ` +
              `tenants=${sweep.tenantsChecked} profiles=${sweep.profilesAnonymized} identifiers=${sweep.identifiersAnonymized}` +
              (ctx.dryRun
                ? " (dry-run: nothing was written" +
                  (sweep.tenantsCountCapped.length > 0
                    ? `; ${sweep.tenantsCountCapped.length} tenant(s) hit the per-tenant counting cap, so the count is a lower bound`
                    : "") +
                  ")"
                : "") +
              (hitPassLimit
                ? ` (WARNING: ${sweep.tenantsHitPassLimit.length} tenant(s) still had rows due after the pass-count safety bound)`
                : "")
          );

          return {
            // An aborted or incomplete run is PARTIAL, not success: the rows it
            // did not reach are still waiting.
            status:
              hasFailedTenants || hitPassLimit || sweep.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: sweep.tenantsChecked,
              profilesAnonymized: sweep.profilesAnonymized,
              identifiersAnonymized: sweep.identifiersAnonymized,
              tenantsHitPassLimit: sweep.tenantsHitPassLimit.length,
              failedTenants: sweep.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${sweep.failedTenants.map((f) => f.tenantId).join(", ")}`
              : hitPassLimit
                ? `Rows still due after the pass bound for: ${sweep.tenantsHitPassLimit.join(", ")}`
                : sweep.aborted
                  ? "Cancelled before every tenant was visited; the remaining rows are unknown."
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
