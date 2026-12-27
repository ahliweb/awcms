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
 * It tells people too (Issue #2405): somebody who was not told yet gets the notice
 * before and waits 72 hours; the notice after goes out with the erasure itself. It also
 * cancels a mail to an erased person that still waits, and removes the address from the
 * others.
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
import { installEmailRecipientRingFromEnv } from "../src/modules/email/domain/email-recipient-ring-env";
import { totalNoticeCount } from "../src/modules/data-lifecycle/application/erasure-notices";
import {
  emailOffWarning,
  erasureNoticeDependencies,
  formatNoticeCounts
} from "./lib/erasure-notice-dependencies";
import { runRetainedProfileAnonymization } from "../src/modules/data-lifecycle/application/retained-profile-anonymization-job";

// Composition root (ADR-0179): the notice after the erasure (Issue #2405) is queued
// under the keyed hash of the address.
installEmailRecipientRingFromEnv();

async function main() {
  const notices = erasureNoticeDependencies(
    "data-lifecycle:retained-profile-anonymization:run"
  );

  if (notices === null) return;

  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "data-lifecycle:retained-profile-anonymization:run",
        description:
          "Anonymises profiles and identifiers that no account owns and that were soft-deleted for more than 90 days (class 'Identitas & akun', epic #1397). Autonomous by owner decision; a legal hold pauses it.",
        handler: async (ctx) => {
          const sweep = await runRetainedProfileAnonymization(
            sql,
            ctx,
            notices
          );
          const hitPassLimit = sweep.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = sweep.failedTenants.length > 0;

          console.log(
            `data-lifecycle:retained-profile-anonymization:run complete — correlationId=${ctx.correlationId} ` +
              `tenants=${sweep.tenantsChecked} profiles=${sweep.profilesAnonymized} identifiers=${sweep.identifiersAnonymized} ` +
              `noticesBefore=${formatNoticeCounts(sweep.noticesBefore)} noticesAfter=${formatNoticeCounts(sweep.noticesAfter)} ` +
              `mailsCancelled=${sweep.mailsCancelled} mailsCleared=${sweep.mailsCleared}` +
              (ctx.dryRun
                ? ` profilesNotTold=${sweep.profilesNotTold} (dry-run: nothing was written; a profile that was not told yet gets its notice first` +
                  (sweep.tenantsCountCapped.length > 0
                    ? `; ${sweep.tenantsCountCapped.length} tenant(s) hit the per-tenant counting cap, so the count is a lower bound`
                    : "") +
                  ")"
                : "") +
              (hitPassLimit
                ? ` (WARNING: ${sweep.tenantsHitPassLimit.length} tenant(s) still had rows due after the pass-count safety bound)`
                : "")
          );

          const warning = emailOffWarning(
            "data-lifecycle:retained-profile-anonymization:run",
            [sweep.noticesBefore, sweep.noticesAfter]
          );
          if (warning !== null) console.warn(warning);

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
              noticesBefore: totalNoticeCount(sweep.noticesBefore),
              noticesAfter: totalNoticeCount(sweep.noticesAfter),
              mailsCancelled: sweep.mailsCancelled,
              mailsCleared: sweep.mailsCleared,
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
