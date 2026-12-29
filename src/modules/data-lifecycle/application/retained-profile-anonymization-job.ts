/**
 * Scheduled run of the autonomous 90-day anonymisation of profiles and
 * identifiers that no account owns — Issue #1843, epic #1397.
 *
 * Shape: the same as `retention-anonymization-job.ts` (#1834): bounded
 * per-tenant passes under `withTenantOrThrow` (the functions refuse any tenant
 * but the transaction's own), a failure in one tenant never stops the others, a
 * run that could not drain its backlog reports `partial` instead of a green
 * line. Unlike that job it WRITES (through `awcms_anonymize_retained_profiles`,
 * the owner's decision of 7 December 2026), so the audit row records the counts
 * of what was overwritten. It never records a name, address or identifier.
 *
 * Issue #2405: a pass is one transaction that asks again everybody who was not told
 * yet, records the notice after, and then erases. A person who gets the notice before
 * only now waits for their 72 hours. `sql/1191` refuses an erasure that skips this. The
 * same transaction cancels a notice before that still waits, and removes the address from
 * the mails of erased people, so that the sweep does not depend on the other job.
 */
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  iterateTenantsInBatches,
  fetchRetentionTenants,
  type BatchPassResult,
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
  type ErasureNoticeCounts,
  type ErasureNoticeDependencies
} from "./erasure-notices";
import {
  anonymizeRetainedProfiles,
  countDueRetainedProfiles
} from "./retained-profile-anonymization";

const DATA_LIFECYCLE_MODULE_KEY = "data_lifecycle";

/** Bounded per pass (per kind); the loop re-runs until a pass changes nothing or hits the pass ceiling. */
const ANONYMIZATION_BATCH_LIMIT = 100;

/** A dry run counts at most this many rows per kind per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

export type RetainedProfileAnonymizationResult = {
  tenantsChecked: number;
  profilesAnonymized: number;
  identifiersAnonymized: number;
  /** Dry run only: profiles whose 90 days are over and that were not told yet. A real run tells them first. */
  profilesNotTold: number;
  /** Notices recorded by this run, before and after the erasure, by outcome. */
  noticesBefore: ErasureNoticeCounts;
  noticesAfter: ErasureNoticeCounts;
  /** Mails of erased people that lost their address, and that were cancelled unsent. */
  mailsCleared: number;
  mailsCancelled: number;
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
  /** Dry run only: tenants whose count hit the cap, so the figure is a lower bound. */
  tenantsCountCapped: string[];
};

async function anonymizationPass(
  sql: Bun.SQL,
  tenantId: string,
  notices: ErasureNoticeDependencies,
  totals: {
    profiles: number;
    identifiers: number;
    before: ErasureNoticeCounts;
    after: ErasureNoticeCounts;
    mailsCleared: number;
    mailsCancelled: number;
  },
  batchLimit: number
): Promise<BatchPassResult> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const before: ErasureNoticeCounts = {};
      const after: ErasureNoticeCounts = {};
      let told = 0;

      // A restored database (Issue #2437): a notice queued now would not leave
      // while its 72 hours run, so nothing is told or erased until the release.
      if ((await readOutboundHold(tx)).held) {
        return {
          count: 0,
          before,
          after,
          mail: { cancelled: 0, cleared: 0 },
          profiles: 0,
          identifiers: 0
        };
      }

      for (const candidate of await listProfileErasureNoticeCandidates(
        tx,
        tenantId,
        "after",
        batchLimit
      )) {
        if (!candidate.told) {
          const outcome = await recordProfileErasureNotice(
            tx,
            tenantId,
            "before",
            candidate,
            notices
          );

          if (outcome === null) continue;
          addNoticeCount(before, outcome);
          if (outcome === "queued") continue;
        }

        const outcome = await recordProfileErasureNotice(
          tx,
          tenantId,
          "after",
          candidate,
          notices
        );

        if (outcome === null) continue;
        addNoticeCount(after, outcome);
        told += 1;
      }

      const done = await anonymizeRetainedProfiles(tx, tenantId, batchLimit);

      // The notice after and the erasure are true together or not at all.
      if (done.profiles !== told) {
        throw new Error(
          `Recorded ${told} notice(s) after an erasure but erased ${done.profiles} profile(s).`
        );
      }

      const mail = await clearErasureNoticeMail(tx, tenantId, batchLimit);

      await auditNoticeCounts(tx, tenantId, before, after);

      if (done.profiles + done.identifiers > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: DATA_LIFECYCLE_MODULE_KEY,
          action: "retained_profile.anonymized",
          resourceType: "profile",
          severity: "warning",
          message: `${done.profiles} profile(s) and ${done.identifiers} identifier(s) soft-deleted for more than 90 days were anonymised.`,
          attributes: {
            profilesAnonymized: done.profiles,
            identifiersAnonymized: done.identifiers
          }
        });
      }

      return {
        // A notice queued here is progress too: the next pass sees other people.
        count:
          done.profiles +
          done.identifiers +
          (before.queued ?? 0) +
          mail.cancelled +
          mail.cleared,
        before,
        after,
        mail,
        ...done
      };
    },
    { workClass: "maintenance" }
  ).then((result) => {
    // Totals are summed only after the tenant transaction COMMITTED.
    totals.profiles += result.profiles;
    totals.identifiers += result.identifiers;
    mergeNoticeCounts(totals.before, result.before);
    mergeNoticeCounts(totals.after, result.after);
    totals.mailsCleared += result.mail.cleared;
    totals.mailsCancelled += result.mail.cancelled;

    return { count: result.count };
  });
}

export type RetainedProfileAnonymizationOptions = {
  /** Rows per kind per pass (default 100). Exposed so a test can drive a backlog past the pass bound cheaply. */
  batchLimit?: number;
  /** Passes per tenant before the run reports `partial` (default: the shared batching bound). */
  maxPasses?: number;
};

export async function runRetainedProfileAnonymization(
  sql: Bun.SQL,
  ctx: JobContext,
  notices: ErasureNoticeDependencies,
  options: RetainedProfileAnonymizationOptions = {}
): Promise<RetainedProfileAnonymizationResult> {
  if (ctx.dryRun) {
    const tenants = await fetchRetentionTenants(sql);
    let profilesAnonymized = 0;
    let identifiersAnonymized = 0;
    let profilesNotTold = 0;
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
        async (tx) => ({
          ...(await countDueRetainedProfiles(tx, tenant.id, DRY_RUN_LIMIT)),
          over: (
            await listProfileErasureNoticeCandidates(
              tx,
              tenant.id,
              "after",
              DRY_RUN_LIMIT
            )
          ).length
        }),
        { workClass: "maintenance" }
      );

      profilesAnonymized += due.profiles;
      identifiersAnonymized += due.identifiers;
      profilesNotTold += due.over - due.profiles;

      if (due.over >= DRY_RUN_LIMIT || due.identifiers >= DRY_RUN_LIMIT) {
        tenantsCountCapped.push(tenant.id);
      }
    }

    return {
      tenantsChecked: tenants.length,
      profilesAnonymized,
      identifiersAnonymized,
      profilesNotTold,
      noticesBefore: {},
      noticesAfter: {},
      mailsCleared: 0,
      mailsCancelled: 0,
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted,
      tenantsCountCapped
    };
  }

  const totals = {
    profiles: 0,
    identifiers: 0,
    before: {},
    after: {},
    mailsCleared: 0,
    mailsCancelled: 0
  };
  const outcome = await iterateTenantsInBatches(
    sql,
    (tenantId) =>
      anonymizationPass(
        sql,
        tenantId,
        notices,
        totals,
        options.batchLimit ?? ANONYMIZATION_BATCH_LIMIT
      ),
    {
      signal: ctx.signal,
      maxPasses: options.maxPasses,
      tenants: await fetchRetentionTenants(sql)
    }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    profilesAnonymized: totals.profiles,
    identifiersAnonymized: totals.identifiers,
    profilesNotTold: 0,
    noticesBefore: totals.before,
    noticesAfter: totals.after,
    mailsCleared: totals.mailsCleared,
    mailsCancelled: totals.mailsCancelled,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted,
    tenantsCountCapped: []
  };
}
