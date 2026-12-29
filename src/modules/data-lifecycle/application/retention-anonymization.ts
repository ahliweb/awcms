/**
 * The 90-day anonymisation sweep of the "Identitas & akun" class — Issue #1834,
 * epic #1397 (owner decision of 6 December 2026), executed through ADR-0094.
 *
 * ## What this file is, and what it deliberately is not
 *
 * The sweep PROPOSES. It opens a `pending_approval` erasure request in
 * `awcms_subject_requests` for each account that has been inactive for 90 days,
 * and stops. A human with `data_lifecycle.subject_erasure.approve` then decides it
 * through the ordinary `decide` endpoint, which is the only code that runs an
 * erasure. ADR-0094 Decision 3 makes an erasure maker/checker because it is
 * irreversible; nothing in the owner's decision waives that for a clock-driven
 * erasure, so nothing here does either. Whether to waive it for this class is
 * the owner's call (an open decision on the PR), not this file's.
 *
 * ## Why the database decides who is due
 *
 * "Due" is one SQL function (`awcms_retention_anonymization_eligible`, sql/881),
 * called from three places that must agree and cannot be allowed to drift: the
 * proposer, the dry run, and the checker's re-check at approval time. Three
 * TypeScript copies of a rule about irreversible erasure is the shape this repo
 * keeps finding broken. The function reads the clock from the database
 * (`deactivated_at` is stamped by a trigger, sql/880), never from the caller.
 *
 * ## The re-check at approval time is not optional
 *
 * A proposal can sit for days. In that time the account can be reactivated, a
 * legal hold can be placed, the last other administrator can be deactivated. The
 * approval therefore asks the same function again, for that one account, on the
 * checker's own transaction, after taking a NO KEY UPDATE lock on the membership row so
 * a concurrent reactivation waits for the erasure's transaction instead of
 * racing it. A proposal that is no longer due is refused, not executed.
 */

import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";

/** Documentation constant: the interval itself lives in sql/881, which is the only place it is applied. */
export const RETENTION_ANONYMIZATION_AFTER_DAYS = 90;

export type EligibleRetentionAccount = {
  tenantUserId: string;
  deactivatedAt: Date;
};

/** One pass of the sweep for one tenant: opens up to `limit` pending requests. Returns how many it opened. */
export async function proposeRetentionAnonymizations(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<number> {
  // Issue #2463: recording a restriction takes the EXCLUSIVE form, so it waits
  // for this pass, and the statement below sees a restriction made before it.
  // It also keeps a legal hold from starting during the pass (Issue #1938).
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT awcms_propose_retention_anonymizations(${tenantId}, ${limit}) AS opened
  `) as { opened: number }[];

  return Number(rows[0]?.opened ?? 0);
}

/**
 * Read-only: the accounts a pass would propose for, oldest first, bounded.
 * Used by the dry run; it opens nothing.
 */
export async function listPendingRetentionProposals(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<EligibleRetentionAccount[]> {
  const rows = (await tx`
    SELECT tenant_user_id, deactivated_at
    FROM awcms_retention_anonymization_eligible(${tenantId}, NULL, true, ${limit})
  `) as { tenant_user_id: string; deactivated_at: Date }[];

  return rows.map((row) => ({
    tenantUserId: row.tenant_user_id,
    deactivatedAt: row.deactivated_at
  }));
}

/**
 * The checker's re-check for ONE account, immediately before an erasure of
 * scope `account_class` runs. Locks the membership row FOR NO KEY UPDATE first,
 * so an administrator reactivating the account in a concurrent transaction waits
 * until this one finishes instead of slipping in between the check and the
 * erasure.
 *
 * NO KEY UPDATE, not SHARE: the erasure that follows UPDATEs this very row
 * (`public_byline_name`), and two checkers approving at once would each hold a
 * SHARE lock and then each wait for the other's to be released, a deadlock
 * (40P01, a 500). NO KEY UPDATE conflicts with itself, so the second approval
 * simply waits, then finds the request already decided and answers 409; and it
 * still conflicts with the status UPDATE of a reactivation, which is the point.
 *
 * `unhandled_only` is false here: the request being approved is itself the
 * pending request the sweep opened, and must not make its own subject look
 * "already handled".
 */
export async function isStillDueForRetentionAnonymization(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string
): Promise<boolean> {
  // Issue #1938: the re-check below reads the legal holds (inside
  // `awcms_retention_anonymization_eligible`, sql/881) and the checker's
  // erasure follows in the same transaction. The tenant's SHARED retention lock
  // makes `createLegalHold` (EXCLUSIVE form) wait for that transaction instead
  // of committing a hold between the re-check and the erasure. Taken before
  // the row lock so the lock order is the same everywhere: retention lock, then
  // rows.
  await lockTenantRetentionShared(tx, tenantId);

  const locked = (await tx`
    SELECT id FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND id = ${tenantUserId}
    FOR NO KEY UPDATE
  `) as { id: string }[];

  if (locked.length === 0) {
    return false;
  }

  const rows = (await tx`
    SELECT tenant_user_id
    FROM awcms_retention_anonymization_eligible(${tenantId}, ${tenantUserId}, false, 1)
  `) as { tenant_user_id: string }[];

  return rows.length > 0;
}
