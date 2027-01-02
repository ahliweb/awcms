/**
 * Scheduled purge of retired payout accounts that never paid anybody (Issue
 * #959, owner decision of 31 December 2026, `sql/1600`).
 *
 * What may be deleted is decided in the database; this file only visits the
 * tenants and calls the function, which answers with a count. Each pass takes
 * the tenant's SHARED retention lock first, so no legal hold and no processing
 * restriction is recorded while it runs (`tenant-retention-lock.ts`). A pass
 * that deleted something writes one audit row with the count and nothing else:
 * the record of destruction names no account and no person.
 *
 * The script asks the payroll addendum gate first and does not call this while
 * payroll is switched off (`scripts/hr-payroll-payout-accounts-purge.ts`).
 *
 * Every tenant is visited, whatever its status and whether `hr_payroll` is on:
 * an erasure that is owed does not wait for a tenant's module switch.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import {
  fetchRetentionTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";

/** Rows per pass; the loop re-runs until a pass deletes nothing or hits the pass bound. */
const PURGE_BATCH_LIMIT = 500;

/** A dry run counts at most this many per tenant (the ceiling of the function). */
const DRY_RUN_LIMIT = 1000;

export type PayoutAccountPurgeResult = {
  tenantsChecked: number;
  /** Deleted, or in a dry run due. */
  accounts: number;
  tenantsHitPassLimit: string[];
  /** Dry run only: tenants whose count hit the ceiling, so it is a lower bound. */
  tenantsCountCapped: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
};

async function purgeFunction(
  tx: Bun.SQL,
  tenantId: string,
  limit: number,
  dryRun: boolean
): Promise<number> {
  const rows = (await tx`
    SELECT awcms_hr_payroll_purge_retired_payout_accounts(
      ${tenantId}::uuid, ${limit}, ${dryRun}
    ) AS count
  `) as { count: number }[];

  return rows[0]?.count ?? 0;
}

export type PayoutAccountPurgeOptions = {
  batchLimit?: number;
  maxPasses?: number;
};

export async function runPayoutAccountPurge(
  sql: Bun.SQL,
  ctx: JobContext,
  options: PayoutAccountPurgeOptions = {}
): Promise<PayoutAccountPurgeResult> {
  const tenants = await fetchRetentionTenants(sql);

  if (ctx.dryRun) {
    let accounts = 0;
    let aborted = false;
    const tenantsCountCapped: string[] = [];

    for (const tenant of tenants) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const due = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => purgeFunction(tx, tenant.id, DRY_RUN_LIMIT, true),
        { workClass: "maintenance" }
      );

      accounts += due;
      if (due >= DRY_RUN_LIMIT) tenantsCountCapped.push(tenant.id);
    }

    return {
      tenantsChecked: tenants.length,
      accounts,
      tenantsHitPassLimit: [],
      tenantsCountCapped,
      failedTenants: [],
      aborted
    };
  }

  let accounts = 0;

  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const count = await withTenantOrThrow(
        sql,
        tenantId,
        async (tx) => {
          await lockTenantRetentionShared(tx, tenantId);

          const purged = await purgeFunction(
            tx,
            tenantId,
            options.batchLimit ?? PURGE_BATCH_LIMIT,
            false
          );

          if (purged > 0) {
            await recordAuditEvent(tx, {
              tenantId,
              moduleKey: "hr_payroll",
              action: "hr_payroll.payout_account.retention_purged",
              resourceType: "payout_account",
              severity: "warning",
              message: `${purged} retired payout account(s) that never paid anybody were deleted, 180 days or more after they were retired.`,
              attributes: { accountsPurged: purged }
            });
          }

          return purged;
        },
        { workClass: "maintenance" }
      );

      // Counted only after the tenant transaction committed.
      accounts += count;

      return { count };
    },
    { signal: ctx.signal, maxPasses: options.maxPasses, tenants }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    accounts,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    tenantsCountCapped: [],
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted
  };
}
