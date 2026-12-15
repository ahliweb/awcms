/**
 * omnichannel-inbox-sla.ts -- `bun run omnichannel-inbox:sla`.
 *
 * Issue #1164, ADR-0160 sections 3 and 4. Scheduled entrypoint for
 * `runSlaJob` (`src/modules/omnichannel-inbox/application/sla-job.ts`), built on
 * the shared job runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry). Not exposed over HTTP.
 *
 * ## It runs as `awcms_app`, on purpose
 *
 * It opens the APP client (`getJobAppDatabaseClient()`: `DATABASE_URL`, or `APP_DIRECT_DATABASE_URL` behind PgBouncer), NOT the
 * worker client, like `hr-commission:intents:post`: deciding whether an assignee
 * is still eligible reads role grants and business-scope assignments, and the
 * breach notice is an e-mail enqueue, and only the runtime role may do those.
 * It decrypts nothing and calls no provider.
 *
 * This file is the COMPOSITION ROOT: the only place that joins the inbox to the
 * `workflow_notification` port's e-mail adapter and to the business-scope
 * hierarchy adapter.
 *
 * Inert (exit 0, nothing touched) while `OMNICHANNEL_INBOX_ENABLED` is not
 * "true". `--dry-run` counts the breaches due now and changes nothing.
 */
import { getJobAppDatabaseClient } from "../src/lib/database/client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry
} from "../src/lib/jobs/job-runner";
import {
  emailRecipientRingPreflightRefusal,
  installEmailRecipientRingFromEnv
} from "../src/modules/email/domain/email-recipient-ring-env";
import { createEmailWorkflowNotificationAdapter } from "../src/modules/email/application/workflow-notification-port-adapter";
import { runSlaJob } from "../src/modules/omnichannel-inbox/application/sla-job";
import { officeScopeHierarchyPortAdapter } from "../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";

// Composition root (ADR-0179 section 2, amended by slice 2b): this process
// enqueues e-mail through the workflow port, which hashes the recipient under
// EMAIL_RECIPIENT_HASH_KEYS, so it installs the ring source itself.
installEmailRecipientRingFromEnv();

async function main() {
  // Preflight (audit M-2 of #1828): with email on and no usable ring the enqueue
  // answers "queued: 0", which this job's callers read as "handled" and consume
  // their pending work. Refuse BEFORE any statement; the work stays pending.
  const refusal = emailRecipientRingPreflightRefusal("omnichannel-inbox:sla");

  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 1;

    return;
  }

  const sql = getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL);
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "omnichannel-inbox:sla",
        description:
          "Unassigns inbox assignees who are no longer eligible, stamps SLA breaches once, notifies each affected assignee, and once a day tells the people who may assign how many unassigned conversations are breached, all through the e-mail outbox. Database-only: no provider call.",
        handler: async (ctx) => {
          const run = await runSlaJob(
            sql,
            {
              hierarchy: officeScopeHierarchyPortAdapter,
              notifier: createEmailWorkflowNotificationAdapter()
            },
            {
              correlationId: ctx.correlationId,
              dryRun: ctx.dryRun,
              signal: ctx.signal
            }
          );

          console.log(
            `omnichannel-inbox:sla complete -- correlationId=${ctx.correlationId} ` +
              (run.inert
                ? "inert (OMNICHANNEL_INBOX_ENABLED is off: nothing touched)"
                : `tenants=${run.tenantsChecked} skipped=${run.tenantsSkipped} ` +
                  `errored=${run.tenantsErrored} revoked=${run.totals.revoked} ` +
                  `breached=${run.totals.breached} notified=${run.totals.notified} ` +
                  `summarised=${run.totals.summarised} summaryQueued=${run.totals.summaryQueued}`) +
              (ctx.dryRun ? " (dry-run: nothing was changed)" : "")
          );

          return {
            status:
              run.tenantsErrored > 0 || run.aborted ? "partial" : "success",
            itemCounts: {
              tenantsChecked: run.tenantsChecked,
              tenantsSkipped: run.tenantsSkipped,
              tenantsErrored: run.tenantsErrored,
              ...run.totals
            },
            detail: run.inert
              ? "Inert: OMNICHANNEL_INBOX_ENABLED is off."
              : run.aborted
                ? "Cancelled before every tenant was visited."
                : run.tenantsErrored > 0
                  ? `${run.tenantsErrored} tenant(s) failed; the others were processed.`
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
