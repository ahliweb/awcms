/**
 * crm-follow-up-scope-impact-report.ts — `bun run crm-follow-up:scope-impact:report`.
 *
 * Issue #1813, ADR-0183 section 7: the READ-ONLY dry run that says, for ONE
 * tenant, who would stop seeing which follow-up tasks, rules and stop signals
 * when the business-scope confinement is on (it is on by default;
 * `CRM_LEADS_SCOPE_ENFORCED=false` is the one rollback switch, shared with
 * leads). Counts only: no name, no e-mail, no id of a person, task, rule or
 * lead. It issues no INSERT, UPDATE or DELETE and is safe to run against
 * production at any time.
 *
 *   bun run crm-follow-up:scope-impact:report -- --tenant <tenant uuid> [--json]
 *
 * One tenant per run on purpose: the connection is the ordinary runtime role
 * under row-level security, which sees one tenant at a time, so the report is
 * exactly what that tenant's own request path sees. It does not evaluate an ABAC
 * `deny` policy (that needs a session), so what it says a caller "still sees" is
 * an upper bound.
 */
import { getDatabaseClient } from "../src/lib/database/client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { officeScopeHierarchyPortAdapter } from "../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import {
  buildFollowUpScopeImpactReport,
  type Split
} from "./lib/crm-follow-up-scope-impact";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(
  argv: readonly string[]
): { tenantId: string; json: boolean } | { error: string } {
  let tenantId: string | null = null;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === "--json") json = true;
    else if (arg === "--tenant") tenantId = argv[(index += 1)] ?? null;
    else return { error: `unknown argument: ${arg}` };
  }

  if (tenantId === null || !UUID.test(tenantId)) {
    return { error: "--tenant <tenant uuid> is required" };
  }

  return { tenantId: tenantId.toLowerCase(), json };
}

const line = (label: string, split: Split) =>
  `  ${label}=${split.total} tenantWidePipelines=${split.tenantWidePipelines} scopedPipelines=${split.scopedPipelines} ` +
  `(unresolvedScope=${split.unresolvedScopePipelines}) unresolvedRows=${split.unresolvedRows}`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if ("error" in args) {
    console.error(`crm-follow-up:scope-impact:report — ${args.error}`);
    process.exitCode = 2;

    return;
  }

  const sql = getDatabaseClient();

  try {
    const report = await withTenantOrThrow(
      sql,
      args.tenantId,
      (tx) =>
        buildFollowUpScopeImpactReport(
          tx,
          args.tenantId,
          new Date(),
          officeScopeHierarchyPortAdapter
        ),
      { workClass: "maintenance" }
    );

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));

      return;
    }

    console.log(
      `crm-follow-up:scope-impact:report tenant=${report.tenantId} (dry run: nothing was changed)`
    );
    console.log(line("openTasks", report.openTasks));
    console.log(line("activeRules", report.activeRules));
    console.log(line("stopSignals", report.stopSignals));
    console.log(
      `  affectedCallers=${report.affectedCallers} callersLosingSight=${report.callersLosingSight} ` +
        `maxTasksLost=${report.maxTasksLostByOneCaller} maxRulesLost=${report.maxRulesLostByOneCaller} ` +
        `maxStopSignalsLost=${report.maxStopSignalsLostByOneCaller} notExamined=${report.callersNotExamined}`
    );
    console.log(
      `  Upper bound: an ABAC deny policy is not evaluated here (it needs a session). A caller is counted on at most ${report.coveredPipelineCap} covered pipelines, as the runtime list does.`
    );
  } catch (error) {
    logScriptFailure("crm-follow-up:scope-impact:report failed", error);
    process.exitCode = 1;
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
