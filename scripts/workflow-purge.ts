/**
 * workflow-purge.ts — `bun run workflow:purge`.
 *
 * Issue #1818, ADR-0185 slice S3. Workflow records are kept 1,825 days after the
 * instance completes, longer for a governed resource type (owner decision of
 * 1 January 2027 on Issue #1397, amending ADR-0185; `sql/1480`). Scheduled worker entrypoint for the workflow retention purge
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
 * holds EXECUTE on five definer functions (the instance and delegation candidate
 * scans and purges, `sql/795`, `sql/947`, `sql/956`, and the read-only dry-run
 * breakdown, `sql/957`), the ids of
 * `awcms_tenants` and the INSERT of its own audit rows, and no privilege on any
 * workflow table: the only way it removes anything is `awcms_workflow_purge_instance`,
 * a definer function owned by a NOLOGIN role that re-decides eligibility in the
 * database (1,825-day clock the database stamped, resource floor, referencers, legal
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
 * candidate function, and deletes nothing. It also prints the ADR-0185 section 10
 * breakdown (why the rest is still there: floor, referrer, legal hold, citing
 * decision) from `awcms_workflow_purge_dry_run_breakdown` (`sql/957`): counts only.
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
  runWorkflowDelegationDryRun,
  runWorkflowDelegationPurge
} from "../src/modules/workflow-approval/application/workflow-delegation-purge";
import {
  WORKFLOW_PURGE_BATCH_LIMIT,
  runWorkflowPurge,
  runWorkflowPurgeDryRun
} from "../src/modules/workflow-approval/application/workflow-retention-purge";
import {
  formatWorkflowPurgeBreakdownReport,
  runWorkflowPurgeBreakdown,
  workflowPurgeBreakdownItemCounts
} from "../src/modules/workflow-approval/application/workflow-purge-breakdown";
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
          "Removes finished workflow approvals (approved, rejected, cancelled) whole, 1,825 days after the database stamped their completion (longer for a governed resource type), and then delegations 1,825 days after they ended, through the reviewed definer functions; a held (a legal hold in force, or released less than 30 days ago), referenced, cited or too-young row is left alone. Dry run unless --commit and WORKFLOW_PURGE_ENABLED=true.",
        handler: async (ctx): Promise<JobHandlerResult> => {
          const onlyTenantId = mode.onlyTenantId;

          if (ctx.dryRun) {
            const dry = await runWorkflowPurgeDryRun(sql, ctx, {
              onlyTenantId
            });
            const delegationDry = await runWorkflowDelegationDryRun(sql, ctx, {
              onlyTenantId
            });
            const breakdown = await runWorkflowPurgeBreakdown(sql, ctx, {
              onlyTenantId
            });
            // The breakdown is an extra report: its failure (or a timeout on a
            // large tenant) is printed as "unavailable" and never decides the
            // job status or exit code, which come from the real dry run.
            const failedList = [...dry.failed, ...delegationDry.failed];
            const failed = failedList.length > 0;

            console.log(
              `workflow:purge DRY RUN — correlationId=${ctx.correlationId} ` +
                `tenants=${dry.tenantsChecked} eligible=${dry.eligible} ` +
                `delegationsEligible=${delegationDry.eligible} ` +
                `oldestCompletedAt=${dry.oldestCompletedAt ?? "none"} ` +
                `batchLimit=${WORKFLOW_PURGE_BATCH_LIMIT} (dry-run: nothing was deleted)` +
                (dry.cappedTenants.length > 0
                  ? ` (the count is a lower bound for ${dry.cappedTenants.length} tenant(s) that hit the scan bound)`
                  : "") +
                (delegationDry.cappedTenants.length > 0
                  ? ` (the delegation count is a lower bound for ${delegationDry.cappedTenants.length} tenant(s) that hit the scan bound)`
                  : "") +
                (failed
                  ? ` (FAILED for ${failedList.length} tenant(s): ${failedList.map((f) => f.tenantId).join(", ")})`
                  : "")
            );

            for (const line of formatWorkflowPurgeBreakdownReport(breakdown)) {
              console.log(line);
            }

            return {
              status:
                failed || dry.aborted || delegationDry.aborted
                  ? "partial"
                  : "success",
              itemCounts: {
                tenantsChecked: dry.tenantsChecked,
                eligible: dry.eligible,
                delegationsEligible: delegationDry.eligible,
                tenantsCapped: dry.cappedTenants.length,
                failedTenants: failedList.length,
                breakdownUnavailableTenants: breakdown.failed.length,
                breakdownCappedTenants: breakdown.cappedTenants.length,
                ...workflowPurgeBreakdownItemCounts(breakdown.totals)
              },
              detail: failed
                ? `Dry-run pass FAILED (error class logged, no message) for: ${failedList.map((f) => f.tenantId).join(", ")}`
                : dry.aborted || delegationDry.aborted
                  ? "Cancelled before every tenant was visited."
                  : breakdown.aborted
                    ? "The breakdown was cancelled before every tenant was visited; the dry run itself completed."
                    : undefined
            };
          }

          const purge = await runWorkflowPurge(sql, ctx, { onlyTenantId });
          // After the instances: a delegation is held while a decision that
          // cites it survives, and those decisions go with their instance.
          const delegations = await runWorkflowDelegationPurge(sql, ctx, {
            onlyTenantId
          });
          const failedIds = [...purge.failed, ...delegations.failed];
          const backlogIds = [
            ...purge.tenantsWithBacklog,
            ...delegations.tenantsWithBacklog
          ];
          const auditLostIds = [
            ...purge.auditFailures,
            ...delegations.auditFailures
          ];
          const failed = failedIds.length > 0;
          const backlog = backlogIds.length > 0;
          const auditLost = auditLostIds.length > 0;

          console.log(
            `workflow:purge complete — correlationId=${ctx.correlationId} ` +
              `tenants=${purge.tenantsChecked} instancesPurged=${purge.totals.instancesPurged} ` +
              `decisions=${purge.totals.decisionsDeleted} assignments=${purge.totals.assignmentsDeleted} ` +
              `joinArrivals=${purge.totals.joinArrivalsDeleted} tasks=${purge.totals.tasksDeleted} ` +
              `skipped=${purge.totals.instancesSkipped} ` +
              `delegationsPurged=${delegations.totals.delegationsPurged} ` +
              `delegationsSkipped=${delegations.totals.delegationsSkipped}` +
              (failed
                ? ` (FAILED for ${failedIds.length} tenant pass(es): ${failedIds.map((f) => f.tenantId).join(", ")})`
                : "") +
              (backlog
                ? ` (${backlogIds.length} tenant pass(es) hit the pass cap with candidates remaining; the next run continues them)`
                : "") +
              (auditLost
                ? ` (the audit row of ${auditLostIds.length} tenant pass(es) could not be written; the purges committed)`
                : "")
          );

          return {
            status:
              failed ||
              backlog ||
              auditLost ||
              purge.aborted ||
              delegations.aborted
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
              delegationsPurged: delegations.totals.delegationsPurged,
              delegationsSkipped: delegations.totals.delegationsSkipped,
              failedTenants: failedIds.length,
              tenantsWithBacklog: backlogIds.length,
              auditFailures: auditLostIds.length
            },
            detail: failed
              ? `Tenant pass FAILED (error class logged, no message) for: ${failedIds.map((f) => f.tenantId).join(", ")}`
              : auditLost
                ? `The audit row could not be written for: ${auditLostIds.join(", ")}`
                : backlog
                  ? `Candidates remain after the pass cap for: ${backlogIds.join(", ")}`
                  : purge.aborted || delegations.aborted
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
