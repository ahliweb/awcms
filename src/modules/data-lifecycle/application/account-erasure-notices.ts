/**
 * The notice before and after the erasure of an account, 90 days after it was
 * deactivated (Issue #2405, ADR-0184).
 *
 * The daily job tells people from 7 days before the date. A person then approves the
 * erasure (`subject-requests/{id}/decide`), at the earliest 72 hours after the notice;
 * the approval queues the notice after, in the transaction that erases. Who is told, when,
 * and with which text is decided by `sql/1192`; that an approval waits for it is enforced
 * by `sql/1193`. This file carries the one thing the database does not have: the keyed
 * hash of the address.
 *
 * Every tenant is visited, whatever its status: somebody of a suspended tenant cannot be
 * told, and that has to be on record.
 */
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import {
  fetchRetentionTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import {
  addNoticeCount,
  auditNoticeMailCleanup,
  auditNoticeCounts,
  checkNoticeAddress,
  mergeNoticeCounts,
  totalNoticeCount,
  type ErasureNoticeCounts,
  type ErasureNoticeDependencies,
  type ErasureNoticeMailCleanup,
  type ErasureNoticeOutcome,
  type RecordedErasureNotice
} from "./erasure-notices";

/** Documentation constant: the wait itself lives in sql/1192 and sql/1193. */
export const ACCOUNT_ERASURE_NOTICE_HOURS = 72;

const NOTICE_BATCH_LIMIT = 100;

/** A dry run counts at most this many people per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

export type AccountErasureNoticeCandidate = {
  tenantUserId: string;
  address: string | null;
};

export async function listAccountErasureNoticeCandidates(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<AccountErasureNoticeCandidate[]> {
  // Before the list is read: a legal hold that starts now waits for this transaction,
  // so nobody is told about an erasure that the hold then stops.
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT tenant_user_id, address
    FROM awcms_account_erasure_notice_candidates(${tenantId}, ${limit})
  `) as { tenant_user_id: string; address: string | null }[];

  return rows.map((row) => ({
    tenantUserId: row.tenant_user_id,
    address: row.address
  }));
}

/** What was stored, or `null` when the database wrote nothing (not due any more, or changed meanwhile). */
async function recordNoticeBefore(
  tx: Bun.SQL,
  tenantId: string,
  { tenantUserId, address }: AccountErasureNoticeCandidate,
  dependencies: ErasureNoticeDependencies
): Promise<ErasureNoticeOutcome | null> {
  const { outcome, addressHash } = await checkNoticeAddress(
    tx,
    tenantId,
    address,
    dependencies
  );
  const rows = (await tx`
    SELECT awcms_record_account_erasure_notice_before(
      ${tenantId}, ${tenantUserId}, ${outcome}, ${address}, ${addressHash}
    ) AS outcome
  `) as { outcome: ErasureNoticeOutcome | null }[];

  return rows[0]?.outcome ?? null;
}

export type AccountErasureNoticeAfter =
  | { recorded: true; outcome: RecordedErasureNotice }
  /** The person has to be told first. `null`: not told yet, or reachable only now. */
  | { recorded: false; approvableFrom: Date | null };

/**
 * For the approval of a retention proposal, before it claims the request: records the
 * notice after and queues its mail, or says that the approval comes too early. The caller
 * has checked that the account is due and holds the lock of its row
 * (`isStillDueForRetentionAnonymization`), and takes this back with a savepoint when it
 * does not erase.
 */
export async function recordAccountErasureNoticeAfter(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  dependencies: ErasureNoticeDependencies
): Promise<AccountErasureNoticeAfter> {
  const addresses = (await tx`
    SELECT awcms_account_erasure_notice_address(${tenantId}, ${tenantUserId}) AS address
  `) as { address: string | null }[];
  const address = addresses[0]?.address ?? null;
  const { outcome, addressHash } = await checkNoticeAddress(
    tx,
    tenantId,
    address,
    dependencies
  );
  const rows = (await tx`
    SELECT awcms_record_account_erasure_notice_after(
      ${tenantId}, ${tenantUserId}, ${outcome}, ${address}, ${addressHash}
    ) AS outcome
  `) as { outcome: RecordedErasureNotice | null }[];
  const stored = rows[0]?.outcome ?? null;

  if (stored !== null) return { recorded: true, outcome: stored };

  const told = (await tx`
    SELECT n.before_recorded_at + make_interval(hours => ${ACCOUNT_ERASURE_NOTICE_HOURS}::int) AS approvable_from
    FROM awcms_data_lifecycle_erasure_notices n
    JOIN awcms_tenant_users tu
      ON tu.tenant_id = n.tenant_id AND tu.id = n.tenant_user_id
     AND tu.deactivated_at = n.episode_started_at
    WHERE n.tenant_id = ${tenantId} AND n.tenant_user_id = ${tenantUserId}
      AND n.before_outcome = 'queued'
  `) as { approvable_from: Date }[];

  return { recorded: false, approvableFrom: told[0]?.approvable_from ?? null };
}

export type AccountErasureApproval =
  | { state: "told"; from: Date }
  | { state: "not_told_yet" }
  | { state: "cannot_be_told" };

/** From when each pending retention proposal can be approved, by request id. */
export async function readAccountErasureApprovals(
  tx: Bun.SQL,
  tenantId: string
): Promise<Map<string, AccountErasureApproval>> {
  const rows = (await tx`
    SELECT r.id, n.before_outcome,
           n.before_recorded_at + make_interval(hours => ${ACCOUNT_ERASURE_NOTICE_HOURS}::int) AS approvable_from
    FROM awcms_subject_requests r
    JOIN awcms_tenant_users tu
      ON tu.tenant_id = r.tenant_id AND tu.id = r.subject_tenant_user_id
    LEFT JOIN awcms_data_lifecycle_erasure_notices n
      ON n.tenant_id = tu.tenant_id AND n.tenant_user_id = tu.id
     AND n.episode_started_at = tu.deactivated_at
    WHERE r.tenant_id = ${tenantId} AND r.origin = 'retention_sweep'
      AND r.status = 'pending_approval'
  `) as {
    id: string;
    before_outcome: ErasureNoticeOutcome | null;
    approvable_from: Date | null;
  }[];

  return new Map(
    rows.map((row) => [
      row.id,
      row.before_outcome === null
        ? { state: "not_told_yet" }
        : row.before_outcome === "queued"
          ? { state: "told", from: row.approvable_from! }
          : { state: "cannot_be_told" }
    ])
  );
}

/**
 * Like `clearErasureNoticeMail`, for the mails of erased accounts: of one account in the
 * transaction of its approval, or of all (`null`) in the daily job. The caller holds the
 * retention lock of the tenant, so a legal hold on the mail cannot start meanwhile.
 */
export async function clearAccountErasureNoticeMail(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string | null,
  limit = NOTICE_BATCH_LIMIT
): Promise<ErasureNoticeMailCleanup> {
  const rows = (await tx`
    SELECT cancelled, cleared
    FROM awcms_clear_account_erasure_notice_mail(${tenantId}, ${tenantUserId}, ${limit})
  `) as ErasureNoticeMailCleanup[];
  const { cancelled, cleared } = rows[0]!;

  await auditNoticeMailCleanup(tx, tenantId, "account", { cancelled, cleared });

  return { cancelled, cleared };
}

export type AccountErasureNoticesResult = {
  tenantsChecked: number;
  /** By outcome. A dry run fills only {@link due} and {@link withoutAddress}. */
  notices: ErasureNoticeCounts;
  due: number;
  withoutAddress: number;
  /** Mails of erased accounts that lost their address, and that were cancelled unsent. */
  mailsCleared: number;
  mailsCancelled: number;
  tenantsHitPassLimit: string[];
  tenantsCountCapped: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
};

/** The daily run. It erases nothing. */
export async function runAccountErasureNotices(
  sql: Bun.SQL,
  ctx: JobContext,
  dependencies: ErasureNoticeDependencies,
  options: { batchLimit?: number; maxPasses?: number } = {}
): Promise<AccountErasureNoticesResult> {
  const tenants = await fetchRetentionTenants(sql);
  const notices: ErasureNoticeCounts = {};
  const tenantsCountCapped: string[] = [];
  let due = 0;
  let withoutAddress = 0;
  let mailsCleared = 0;
  let mailsCancelled = 0;

  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const recorded: ErasureNoticeCounts = {};
      const batchLimit = options.batchLimit ?? NOTICE_BATCH_LIMIT;
      let cleanup: ErasureNoticeMailCleanup = { cancelled: 0, cleared: 0 };

      await withTenantOrThrow(
        sql,
        tenantId,
        async (tx) => {
          // A restored database (Issue #2437): the 72 hours of a notice start
          // when it is queued, so none is queued while mail is held.
          if (!ctx.dryRun && (await readOutboundHold(tx)).held) return;

          const candidates = await listAccountErasureNoticeCandidates(
            tx,
            tenantId,
            ctx.dryRun ? DRY_RUN_LIMIT : batchLimit
          );

          if (ctx.dryRun) {
            due += candidates.length;
            withoutAddress += candidates.filter(
              (candidate) => candidate.address === null
            ).length;
            if (candidates.length >= DRY_RUN_LIMIT) {
              tenantsCountCapped.push(tenantId);
            }

            return;
          }

          for (const candidate of candidates) {
            const result = await recordNoticeBefore(
              tx,
              tenantId,
              candidate,
              dependencies
            );

            if (result !== null) addNoticeCount(recorded, result);
          }

          await auditNoticeCounts(tx, tenantId, recorded, {}, "account");
          cleanup = await clearAccountErasureNoticeMail(
            tx,
            tenantId,
            null,
            batchLimit
          );
        },
        { workClass: "maintenance" }
      );

      // Summed only after the transaction of the tenant committed.
      mergeNoticeCounts(notices, recorded);
      mailsCleared += cleanup.cleared;
      mailsCancelled += cleanup.cancelled;

      return {
        count: totalNoticeCount(recorded) + cleanup.cleared + cleanup.cancelled
      };
    },
    { signal: ctx.signal, maxPasses: options.maxPasses, tenants }
  );

  return {
    tenantsChecked: tenants.length,
    notices,
    due,
    withoutAddress,
    mailsCleared,
    mailsCancelled,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    tenantsCountCapped,
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted
  };
}
