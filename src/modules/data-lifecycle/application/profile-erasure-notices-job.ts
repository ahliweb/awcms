/**
 * The daily run that tells people their profile will be erased, from 7 days before the
 * date (Issue #2405, ADR-0188). It erases nothing; the sweep of
 * `retained-profile-anonymization-job.ts` does, 72 hours after the notice at the
 * earliest. After that it removes the address of the erased person from the two mails.
 *
 * Every tenant is visited, whatever its status, like the sweep: somebody of a
 * suspended tenant cannot be told, and that has to be on record.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  fetchRetentionTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import {
  addNoticeCount,
  auditNoticeCounts,
  clearErasureNoticeMail,
  listProfileErasureNoticeCandidates,
  mergeNoticeCounts,
  recordProfileErasureNotice,
  totalNoticeCount,
  type ErasureNoticeCounts,
  type ErasureNoticeDependencies
} from "./erasure-notices";

const NOTICE_BATCH_LIMIT = 100;

/** A dry run counts at most this many people per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

export type ProfileErasureNoticesResult = {
  tenantsChecked: number;
  /** By outcome. A dry run fills only the three counts below. */
  notices: ErasureNoticeCounts;
  due: number;
  withoutAddress: number;
  organizations: number;
  /** Mails of erased people that lost their address. */
  mailsCleared: number;
  tenantsHitPassLimit: string[];
  tenantsCountCapped: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
};

export async function runProfileErasureNotices(
  sql: Bun.SQL,
  ctx: JobContext,
  dependencies: ErasureNoticeDependencies,
  options: { batchLimit?: number; maxPasses?: number } = {}
): Promise<ProfileErasureNoticesResult> {
  const tenants = await fetchRetentionTenants(sql);
  const notices: ErasureNoticeCounts = {};
  const tenantsCountCapped: string[] = [];
  let due = 0;
  let withoutAddress = 0;
  let organizations = 0;
  let mailsCleared = 0;

  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const recorded: ErasureNoticeCounts = {};
      const batchLimit = options.batchLimit ?? NOTICE_BATCH_LIMIT;
      let cleared = 0;

      await withTenantOrThrow(
        sql,
        tenantId,
        async (tx) => {
          const candidates = await listProfileErasureNoticeCandidates(
            tx,
            tenantId,
            "before",
            ctx.dryRun ? DRY_RUN_LIMIT : batchLimit
          );

          if (ctx.dryRun) {
            due += candidates.length;
            withoutAddress += candidates.filter(
              (candidate) => candidate.person && candidate.address === null
            ).length;
            organizations += candidates.filter(
              (candidate) => !candidate.person
            ).length;
            if (candidates.length >= DRY_RUN_LIMIT) {
              tenantsCountCapped.push(tenantId);
            }

            return;
          }

          for (const candidate of candidates) {
            const result = await recordProfileErasureNotice(
              tx,
              tenantId,
              "before",
              candidate,
              dependencies
            );

            if (result !== null) addNoticeCount(recorded, result);
          }

          await auditNoticeCounts(tx, tenantId, recorded, {});
          cleared = await clearErasureNoticeMail(tx, tenantId, batchLimit);
        },
        { workClass: "maintenance" }
      );

      // Summed only after the transaction of the tenant committed.
      mergeNoticeCounts(notices, recorded);
      mailsCleared += cleared;

      return { count: totalNoticeCount(recorded) + cleared };
    },
    { signal: ctx.signal, maxPasses: options.maxPasses, tenants }
  );

  return {
    tenantsChecked: tenants.length,
    notices,
    due,
    withoutAddress,
    organizations,
    mailsCleared,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    tenantsCountCapped,
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted
  };
}
