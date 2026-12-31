/**
 * crm-follow-up-retention-purge.ts — `bun run crm-follow-up:retention:purge`.
 *
 * Issue #1485 (ADR-0159 open question O4, owner decision K19.8: closed tasks and
 * settled notifications are deleted after 12 months). Internal worker entrypoint
 * — not exposed over HTTP, run on a schedule. Drives
 * `src/modules/crm-follow-up/application/crm-follow-up-retention-purge.ts` per
 * tenant in bounded passes until a pass deletes nothing or
 * `MAX_PASSES_PER_TENANT` is hit. Like `social-publishing:retention:purge` it
 * does NOT go through `runJob`, so it has no advisory lock — schedule it from ONE
 * cron entry.
 *
 * Runs regardless of the follow-up switches: a deployment that switched the
 * module off still holds rows from when it was on. It removes only whole CLOSED
 * tasks (with their actions and notifications) that have been closed for the
 * whole window (default and minimum 365 days: `sql/466` refuses the worker
 * anything younger). It never removes an open or escalated task, a stop signal,
 * a rule or a revision.
 *
 * The same run then empties the title of staff tasks whose lead was anonymized or
 * no longer exists, and of closed ones that a legal hold kept until now (Issue
 * #2337, `application/staff-title-erasure.ts`). The two steps are counted apart,
 * and a failure of either makes the run fail.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { crmLeadRestrictionHoldPortAdapter } from "../src/modules/crm-leads/application/lead-restriction-hold-port-adapter";
import { createCrmLeadPortAdapter } from "../src/modules/crm-leads/application/crm-lead-port-adapter";
import { purgeCrmFollowUp } from "../src/modules/crm-follow-up/application/crm-follow-up-retention-purge";
import {
  eraseStaffTaskTitles,
  type StaffTitleErasureResult
} from "../src/modules/crm-follow-up/application/staff-title-erasure";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";

const MAX_PASSES_PER_TENANT = 50;

type TenantRow = { id: string };

export type PurgeRunTotals = {
  tenants: number;
  tasks: number;
  actions: number;
  notifications: number;
  heldTenants: number;
  failedTenants: number;
};

/**
 * One scheduled run over every tenant. A tenant that throws is counted and the
 * others still run (one broken tenant must not stop the rest); the caller turns
 * `failedTenants > 0` into a non-zero exit so the scheduler sees the failure.
 * `purge` is injectable for the unit test only.
 */
export async function purgeAllTenants(
  sql: Bun.SQL,
  correlationId: string,
  purge: typeof purgeCrmFollowUp = purgeCrmFollowUp
): Promise<PurgeRunTotals> {
  // EVERY tenant, not only active ones: a suspended tenant's history ages too.
  const tenants = (await sql`SELECT id FROM awcms_tenants`) as TenantRow[];
  const totals: PurgeRunTotals = {
    tenants: tenants.length,
    tasks: 0,
    actions: 0,
    notifications: 0,
    heldTenants: 0,
    failedTenants: 0
  };

  for (const tenant of tenants) {
    try {
      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        const result = await purge(
          sql,
          tenant.id,
          legalHoldGuardPortAdapter,
          crmLeadRestrictionHoldPortAdapter,
          { correlationId }
        );

        totals.tasks += result.purgedTasks;
        totals.actions += result.purgedActions;
        totals.notifications += result.purgedNotifications;

        if (result.held) {
          totals.heldTenants += 1;
          break;
        }

        if (
          result.purgedTasks +
            result.purgedActions +
            result.purgedNotifications ===
          0
        ) {
          break;
        }
      }
    } catch (error) {
      // tx-swallow-ok: `sql` here is the pooled client, not a transaction:
      // each tenant pass opens and finishes its own transaction inside
      // purgeCrmFollowUp (withTenantOrThrow), so a failed tenant has already
      // rolled back and the next tenant starts clean.
      totals.failedTenants += 1;
      logScriptFailure(
        "crm-follow-up:retention:purge tenant pass FAILED",
        error
      );
    }
  }

  return totals;
}

export type TitleRunTotals = {
  tenants: number;
  titles: number;
  heldTenants: number;
  failedTenants: number;
};

const eraseTitles = (
  sql: Bun.SQL,
  tenantId: string,
  correlationId: string
): Promise<StaffTitleErasureResult> =>
  eraseStaffTaskTitles(
    sql,
    tenantId,
    {
      leadPort: createCrmLeadPortAdapter(),
      legalHoldGuard: legalHoldGuardPortAdapter
    },
    { correlationId }
  );

/**
 * The title step over every tenant, active or not, with the same isolation as
 * `purgeAllTenants`. `erase` is injectable for the unit test only.
 */
export async function eraseStaffTitlesForAllTenants(
  sql: Bun.SQL,
  correlationId: string,
  erase: typeof eraseTitles = eraseTitles
): Promise<TitleRunTotals> {
  const tenants = (await sql`SELECT id FROM awcms_tenants`) as TenantRow[];
  const totals: TitleRunTotals = {
    tenants: tenants.length,
    titles: 0,
    heldTenants: 0,
    failedTenants: 0
  };

  for (const tenant of tenants) {
    try {
      const result = await erase(sql, tenant.id, correlationId);

      totals.titles += result.erased;
      if (result.held) totals.heldTenants += 1;
    } catch (error) {
      // tx-swallow-ok: `sql` here is the pooled client, not a transaction: each
      // page of a tenant opens and finishes its own transaction, so a failed
      // tenant has already rolled back and the next one starts clean.
      totals.failedTenants += 1;
      logScriptFailure(
        "crm-follow-up:retention:purge title step FAILED",
        error
      );
    }
  }

  return totals;
}

async function main() {
  const sql = getWorkerDatabaseClient();
  const correlationId = crypto.randomUUID();

  try {
    const totals = await purgeAllTenants(sql, correlationId);

    console.log(
      `crm-follow-up:retention:purge complete — correlationId=${correlationId} ` +
        `tenants=${totals.tenants} tasks=${totals.tasks} ` +
        `actions=${totals.actions} notifications=${totals.notifications} ` +
        `heldTenants=${totals.heldTenants} failedTenants=${totals.failedTenants}`
    );

    const titles = await eraseStaffTitlesForAllTenants(sql, correlationId);

    console.log(
      `crm-follow-up:retention:purge staff titles complete — ` +
        `correlationId=${correlationId} tenants=${titles.tenants} ` +
        `titles=${titles.titles} heldTenants=${titles.heldTenants} ` +
        `failedTenants=${titles.failedTenants}`
    );

    // A tenant that failed is a failed run: the scheduler must see it.
    if (totals.failedTenants + titles.failedTenants > 0) process.exitCode = 1;
  } catch (error) {
    // tx-swallow-ok: `sql` here is the pooled client, not a transaction; every
    // tenant pass committed or rolled back on its own before this point.
    logScriptFailure("crm-follow-up:retention:purge FAILED", error);
    process.exitCode = 1;
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
