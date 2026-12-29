/**
 * data-lifecycle-erasure-notices.ts — `bun run data-lifecycle:erasure-notices:queue`.
 *
 * Issue #2405, ADR-0188. Tells people, from 7 days before the date, that the profile
 * an organization deleted will be erased. Scheduled worker entrypoint for
 * `runProfileErasureNotices`, built on the shared worker runner. Not exposed over HTTP.
 *
 * It queues mail through one narrow SECURITY DEFINER function (`sql/1190`) and erases
 * nothing. For somebody who is erased, it cancels a mail that still waits and removes the
 * address from the others (within a day after a mail was sent, on a daily schedule).
 * Somebody who cannot be told (no address, a blocked address, e-mail off, the tenant
 * suspended) is recorded and asked again on the next run.
 *
 * `--dry-run`: counts who a real run would tell, per tenant, and writes nothing.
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
import { totalNoticeCount } from "../src/modules/data-lifecycle/application/erasure-notices";
import { runProfileErasureNotices } from "../src/modules/data-lifecycle/application/profile-erasure-notices-job";
import { installEmailRecipientRingFromEnv } from "../src/modules/email/domain/email-recipient-ring-env";
import {
  emailOffWarning,
  erasureNoticeDependencies,
  formatNoticeCounts
} from "./lib/erasure-notice-dependencies";

const JOB_NAME = "data-lifecycle:erasure-notices:queue";

// Composition root (ADR-0179): the queue stores the keyed hash of the address.
installEmailRecipientRingFromEnv();

async function main() {
  const dependencies = erasureNoticeDependencies(JOB_NAME);

  if (dependencies === null) return;

  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: JOB_NAME,
        description:
          "Queues the notice before the automatic erasure of a deleted profile, from 7 days before the date, and records who cannot be told. Erases nothing.",
        handler: async (ctx) => {
          const run = await runProfileErasureNotices(sql, ctx, dependencies);
          const hitPassLimit = run.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = run.failedTenants.length > 0;

          console.log(
            `${JOB_NAME} complete — correlationId=${ctx.correlationId} tenants=${run.tenantsChecked} ` +
              (ctx.dryRun
                ? `due=${run.due} withoutAddress=${run.withoutAddress} organizations=${run.organizations} (dry-run: nothing was written` +
                  (run.tenantsCountCapped.length > 0
                    ? `; ${run.tenantsCountCapped.length} tenant(s) hit the per-tenant counting cap, so the count is a lower bound`
                    : "") +
                  ")"
                : `notices=${formatNoticeCounts(run.notices)} mailsCancelled=${run.mailsCancelled} mailsCleared=${run.mailsCleared}`)
          );

          const warning = emailOffWarning(JOB_NAME, [run.notices]);
          if (warning !== null) console.warn(warning);

          return {
            // A notice that was not reached moves the erasure of that person.
            status:
              hasFailedTenants || hitPassLimit || run.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: run.tenantsChecked,
              noticesQueued: run.notices.queued ?? 0,
              notTold:
                totalNoticeCount(run.notices) - (run.notices.queued ?? 0),
              due: run.due,
              mailsCancelled: run.mailsCancelled,
              mailsCleared: run.mailsCleared,
              tenantsHitPassLimit: run.tenantsHitPassLimit.length,
              failedTenants: run.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${run.failedTenants.map((f) => f.tenantId).join(", ")}`
              : hitPassLimit
                ? `People still to be told after the pass bound for: ${run.tenantsHitPassLimit.join(", ")}`
                : run.aborted
                  ? "Cancelled before every tenant was visited."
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
