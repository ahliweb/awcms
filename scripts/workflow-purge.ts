/**
 * workflow-purge.ts — `bun run workflow:purge`.
 *
 * Issue #1818, ADR-0185 slice S3 (owner decision of 7 December 2026: workflow
 * records are kept 24 months after the instance completes, longer for a governed
 * resource type). Scheduled worker entrypoint for the workflow retention purge
 * (`src/modules/workflow-approval/application/workflow-retention-purge.ts`).
 *
 * THIS JOB IS A DRY RUN UNLESS IT IS TOLD TWICE. It deletes only with `--commit`
 * AND `WORKFLOW_PURGE_ENABLED=true`; the crontab line ships commented out. A
 * deleted approval cannot be restored, so the owner enables it per environment
 * AFTER reading a dry-run report, and the first commit run is limited to one
 * tenant with `--tenant=<uuid>` (ADR-0185 owner decision 7). `--commit` without
 * the environment gate is refused with exit 1.
 *
 * ## It runs as its own role, `awcms_workflow_purge`
 *
 * Connected through `WORKFLOW_PURGE_DATABASE_URL`, with NO fallback. The role
 * holds EXECUTE on the two purge functions (`sql/795`, `sql/947`), the ids of
 * `awcms_tenants` and the INSERT of its own audit rows, and no privilege on any
 * workflow table: the only way it removes anything is `awcms_workflow_purge_instance`,
 * a definer function owned by a NOLOGIN role that re-decides eligibility in the
 * database (24-month clock the database stamped, resource floor, referencers, legal
 * holds). The runner withholds every shared database login from this job
 * (`dedicatedRoleTargets`) and the job refuses to start next to one.
 *
 * ## Which tenants
 *
 * EVERY tenant, whatever its `status` (Issue #1939). A legal hold (tenant-wide or
 * on a `workflow.*` descriptor) holds the instances it covers, decided inside the
 * database under the tenant's shared retention lock (Issue #1938).
 *
 * `--dry-run`: counts what a real run would reach per tenant by paging the same
 * candidate function, and deletes nothing.
 */
import {
  assertConnectedAsWorkflowPurgeRole,
  assertNoSharedLogins,
  getWorkflowPurgeDatabaseClient
} from "../src/lib/database/workflow-purge-client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry,
  type JobHandlerResult
} from "../src/lib/jobs/job-runner";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  WORKFLOW_PURGE_BATCH_LIMIT,
  runWorkflowPurge,
  runWorkflowPurgeDryRun
} from "../src/modules/workflow-approval/application/workflow-retention-purge";
import { resolveWorkflowPurgeMode } from "../src/modules/workflow-approval/domain/workflow-purge-config";

/**
 * The job's own connection, or `null` (logged, exit 1): never a broader fallback,
 * never with a shared login in the environment, and never unless the server says
 * it is the purge role.
 */
async function openPurgeConnection(): Promise<Bun.SQL | null> {
  try {
    assertNoSharedLogins();

    const connection = getWorkflowPurgeDatabaseClient();

    await assertConnectedAsWorkflowPurgeRole(connection);

    return connection;
  } catch (error) {
    logScriptFailure("workflow:purge REFUSED", error);
    process.exitCode = 1;

    return null;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = resolveWorkflowPurgeMode(argv);

  if (mode.kind === "refused") {
    console.error(`workflow:purge REFUSED — ${mode.reason}`);
    process.exitCode = 1;

    return;
  }

  const sql = await openPurgeConnection();

  if (sql === null) return;

  const cliOptions = parseJobCliArgs(argv);

  try {
    const result = await runJob(
      {
        name: "workflow:purge",
        description:
          "Removes finished workflow approvals (approved, rejected, cancelled) whole, 24 months after the database stamped their completion (longer for a governed resource type), through the reviewed definer function; a held, referenced or too-young instance is left alone. Dry run unless --commit and WORKFLOW_PURGE_ENABLED=true.",
        handler: async (ctx): Promise<JobHandlerResult> => {
          const onlyTenantId = mode.onlyTenantId;

          if (ctx.dryRun) {
            const dry = await runWorkflowPurgeDryRun(sql, ctx, {
              onlyTenantId
            });
            const failed = dry.failed.length > 0;

            console.log(
              `workflow:purge DRY RUN — correlationId=${ctx.correlationId} ` +
                `tenants=${dry.tenantsChecked} eligible=${dry.eligible} ` +
                `oldestCompletedAt=${dry.oldestCompletedAt ?? "none"} ` +
                `batchLimit=${WORKFLOW_PURGE_BATCH_LIMIT} (dry-run: nothing was deleted)` +
                (dry.cappedTenants.length > 0
                  ? ` (the count is a lower bound for ${dry.cappedTenants.length} tenant(s) that hit the scan bound)`
                  : "") +
                (failed
                  ? ` (FAILED for ${dry.failed.length} tenant(s): ${dry.failed.map((f) => f.tenantId).join(", ")})`
                  : "")
            );

            return {
              status: failed || dry.aborted ? "partial" : "success",
              itemCounts: {
                tenantsChecked: dry.tenantsChecked,
                eligible: dry.eligible,
                tenantsCapped: dry.cappedTenants.length,
                failedTenants: dry.failed.length
              },
              detail: failed
                ? `Dry-run pass FAILED (error class logged, no message) for: ${dry.failed.map((f) => f.tenantId).join(", ")}`
                : dry.aborted
                  ? "Cancelled before every tenant was visited."
                  : undefined
            };
          }

          const purge = await runWorkflowPurge(sql, ctx, { onlyTenantId });
          const failed = purge.failed.length > 0;
          const backlog = purge.tenantsWithBacklog.length > 0;
          const auditLost = purge.auditFailures.length > 0;

          console.log(
            `workflow:purge complete — correlationId=${ctx.correlationId} ` +
              `tenants=${purge.tenantsChecked} instancesPurged=${purge.totals.instancesPurged} ` +
              `decisions=${purge.totals.decisionsDeleted} assignments=${purge.totals.assignmentsDeleted} ` +
              `joinArrivals=${purge.totals.joinArrivalsDeleted} tasks=${purge.totals.tasksDeleted} ` +
              `skipped=${purge.totals.instancesSkipped}` +
              (failed
                ? ` (FAILED for ${purge.failed.length} tenant pass(es): ${purge.failed.map((f) => f.tenantId).join(", ")})`
                : "") +
              (backlog
                ? ` (${purge.tenantsWithBacklog.length} tenant(s) hit the pass cap with candidates remaining; the next run continues them)`
                : "") +
              (auditLost
                ? ` (the audit row of ${purge.auditFailures.length} tenant(s) could not be written; the purges committed)`
                : "")
          );

          return {
            status:
              failed || backlog || auditLost || purge.aborted
                ? "partial"
                : "success",
            itemCounts: {
              tenantsChecked: purge.tenantsChecked,
              instancesPurged: purge.totals.instancesPurged,
              decisionsDeleted: purge.totals.decisionsDeleted,
              assignmentsDeleted: purge.totals.assignmentsDeleted,
              joinArrivalsDeleted: purge.totals.joinArrivalsDeleted,
              tasksDeleted: purge.totals.tasksDeleted,
              instancesSkipped: purge.totals.instancesSkipped,
              failedTenants: purge.failed.length,
              tenantsWithBacklog: purge.tenantsWithBacklog.length,
              auditFailures: purge.auditFailures.length
            },
            detail: failed
              ? `Tenant pass FAILED (error class logged, no message) for: ${purge.failed.map((f) => f.tenantId).join(", ")}`
              : auditLost
                ? `The audit row could not be written for: ${purge.auditFailures.join(", ")}`
                : backlog
                  ? `Candidates remain after the pass cap for: ${purge.tenantsWithBacklog.join(", ")}`
                  : purge.aborted
                    ? "Cancelled before every tenant was visited; the remaining instances are unknown."
                    : undefined
          };
        }
      },
      { sql, dryRun: mode.dryRun || cliOptions.dryRun }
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
