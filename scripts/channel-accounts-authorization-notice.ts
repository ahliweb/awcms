/**
 * channel-accounts-authorization-notice.ts --
 * `bun run channel-accounts:authorization-notice`.
 *
 * Issue #2358, ADR-0205. Scheduled worker entrypoint for
 * `runAuthorizationNoticeJob`
 * (`src/modules/channel-accounts/application/authorization-notice-job.ts`), built
 * on the shared job runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry). Not exposed over HTTP.
 *
 * This file is the COMPOSITION ROOT that joins `channel_accounts` to the
 * `workflow_notification` capability (the `email` adapter). It performs no
 * network call: the email is one row in the outbox, `email:dispatch` sends it.
 *
 * Inert (exit 0, nothing visited) unless `CHANNEL_ACCOUNTS_ENABLED=true`.
 * `--dry-run` counts the grants that are due and queues nothing.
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
import { runAuthorizationNoticeJob } from "../src/modules/channel-accounts/application/authorization-notice-job";
import { createEmailWorkflowNotificationAdapter } from "../src/modules/email/application/workflow-notification-port-adapter";
import {
  emailRecipientRingPreflightRefusal,
  installEmailRecipientRingFromEnv
} from "../src/modules/email/domain/email-recipient-ring-env";

const JOB = "channel-accounts:authorization-notice";

// Composition root (ADR-0179 section 2): this process enqueues email, which
// hashes the recipient under EMAIL_RECIPIENT_HASH_KEYS.
installEmailRecipientRingFromEnv();

async function main() {
  const refusal = emailRecipientRingPreflightRefusal(JOB);

  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 1;

    return;
  }

  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: JOB,
        description:
          "Queues one email per conversation authorization that ended, to the owners of the channel account. Database-only: no provider call, no decryption.",
        handler: async (ctx) => {
          const { inert, aborted, ...counts } = await runAuthorizationNoticeJob(
            sql,
            { notifier: createEmailWorkflowNotificationAdapter() },
            {
              correlationId: ctx.correlationId,
              dryRun: ctx.dryRun,
              signal: ctx.signal
            }
          );

          console.log(
            `${JOB} complete -- correlationId=${ctx.correlationId} ` +
              (inert
                ? "inert (CHANNEL_ACCOUNTS_ENABLED is off: nothing touched)"
                : `tenants=${counts.tenantsChecked} errored=${counts.tenantsErrored} ` +
                  `due=${counts.due} notified=${counts.notified} ` +
                  `undelivered=${counts.undelivered}`) +
              (ctx.dryRun ? " (dry-run: nothing was queued)" : "")
          );

          return {
            status:
              counts.tenantsErrored > 0 || counts.undelivered > 0 || aborted
                ? "partial"
                : "success",
            itemCounts: counts,
            detail: aborted
              ? "Cancelled before every tenant was visited."
              : counts.tenantsErrored > 0
                ? `${counts.tenantsErrored} tenant(s) failed; the others were processed.`
                : counts.undelivered > 0
                  ? `${counts.undelivered} notice(s) could not be queued: check that the template ${"`channel.authorization_ended`"} exists and that the owners have a usable address.`
                  : undefined
          };
        }
      },
      { sql, dryRun: cliOptions.dryRun }
    );

    printJobTelemetry(result);
    await writeJobTelemetry(result, cliOptions.jsonOutputPath);

    if (!isJobResultOk(result)) console.error(formatJobOutcomeLine(result));

    applyJobExitCode(result);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
