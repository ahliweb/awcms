/**
 * granter-bounds-impact-report.ts: `bun run identity-access:granter-bounds:report`.
 *
 * ADR-0191 step 4: the READ-ONLY dry run to read before moving
 * `IDENTITY_ACCESS_GRANTER_BOUND_MODE` from `report` to `enforce`, for ONE
 * tenant. Counts and masked ids only; it issues no INSERT, UPDATE or DELETE.
 *
 *   bun run identity-access:granter-bounds:report -- --tenant <tenant uuid> [--days 30] [--max 200] [--json]
 *
 * Exit code 0 means the report ran (read the VERDICT line); 1 is a failure.
 */
import { getDatabaseClient } from "../src/lib/database/client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  buildGranterBoundsImpactReport,
  DEFAULT_WINDOW_DAYS,
  MAX_EXAMINED_ARTIFACTS,
  MAX_EXAMINED_CEILING,
  formatReport,
  MAX_WINDOW_DAYS
} from "../src/modules/identity-access/application/granter-bounds-impact-report";
import { officeScopeHierarchyPortAdapter } from "../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(
  argv: readonly string[]
):
  | { tenantId: string; days: number; max: number; json: boolean }
  | { error: string } {
  let tenantId: string | null = null;
  let days = DEFAULT_WINDOW_DAYS;
  let max = MAX_EXAMINED_ARTIFACTS;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === "--json") json = true;
    else if (arg === "--tenant") tenantId = argv[(index += 1)] ?? null;
    else if (arg === "--days") {
      const parsed = Number(argv[(index += 1)]);

      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_WINDOW_DAYS) {
        return {
          error: `--days must be an integer from 1 to ${MAX_WINDOW_DAYS}`
        };
      }

      days = parsed;
    } else if (arg === "--max") {
      const parsed = Number(argv[(index += 1)]);

      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_EXAMINED_CEILING
      ) {
        return {
          error: `--max must be an integer from 1 to ${MAX_EXAMINED_CEILING}`
        };
      }

      max = parsed;
    } else return { error: `unknown argument: ${arg}` };
  }

  if (tenantId === null || !UUID.test(tenantId)) {
    return { error: "--tenant <tenant uuid> is required" };
  }

  return { tenantId: tenantId.toLowerCase(), days, max, json };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if ("error" in args) {
    console.error(`identity-access:granter-bounds:report: ${args.error}`);
    process.exitCode = 2;

    return;
  }

  const sql = getDatabaseClient();

  try {
    const report = await withTenantOrThrow(
      sql,
      args.tenantId,
      (tx) =>
        buildGranterBoundsImpactReport(
          tx,
          args.tenantId,
          new Date(),
          args.days,
          undefined,
          args.max,
          officeScopeHierarchyPortAdapter
        ),
      { workClass: "maintenance" }
    );

    if (args.json) console.log(JSON.stringify(report, null, 2));
    else for (const line of formatReport(report)) console.log(line);
  } catch (error) {
    logScriptFailure("identity-access:granter-bounds:report failed", error);
    process.exitCode = 1;
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
