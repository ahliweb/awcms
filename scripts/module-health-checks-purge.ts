/**
 * module-health-checks-purge.ts — `bun run modules:health-checks:purge`.
 *
 * Issue #1397: deletes module health check results older than 90 days, in
 * bounded batches, as `awcms_worker` (sql/1450) when `WORKER_DATABASE_URL` is
 * set. `--dry-run` counts and deletes nothing.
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
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import {
  countExpiredHealthChecks,
  purgeExpiredHealthChecks
} from "../src/modules/module-management/application/health-check-purge";

const MAX_PASSES = 50;

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "modules:health-checks:purge",
        description: "Deletes module health check results older than 90 days.",
        handler: async (ctx) => {
          let deleted = 0;
          let backlog = false;

          if (ctx.dryRun) {
            deleted = await countExpiredHealthChecks(sql);
          } else {
            for (let pass = 0; ; pass++) {
              if (ctx.signal?.aborted || pass === MAX_PASSES) {
                backlog = true;
                break;
              }

              const count = await purgeExpiredHealthChecks(sql);

              if (count === 0) break;
              deleted += count;
            }
          }

          console.log(
            `modules:health-checks:purge ${ctx.dryRun ? "DRY RUN" : "complete"} — ` +
              `correlationId=${ctx.correlationId} rows=${deleted}` +
              (ctx.dryRun ? " (dry-run: nothing was deleted)" : "")
          );

          return {
            status: backlog ? "partial" : "success",
            itemCounts: { healthCheckRows: deleted },
            detail: backlog ? "rows are left for the next run" : undefined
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
  await main().catch((error: unknown) => {
    console.error(safeErrorDetail(error));
    process.exitCode = 1;
  });
}
