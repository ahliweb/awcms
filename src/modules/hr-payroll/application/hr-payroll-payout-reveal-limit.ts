/**
 * How many account numbers one login may open, and how often it may type a wrong
 * one at an approval (Issue #959, ADR-0137 section 4).
 *
 * The count is the audit trail itself: every reveal and every wrong number writes
 * a row, and `awcms_app` can neither change nor delete one. So there is no second counter to keep in step, and none
 * the web process could reset. The shared limiter is not enough here: without Redis
 * it counts per process, and it can be set to report only.
 *
 * It counts per login and tenant. A person with two logins has it twice.
 *
 * It also orders reveals against approvals: whoever has revealed a number may not
 * approve it, and that is read from the same trail.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type { PayrollActor } from "./hr-payroll-actor";

export const PAYOUT_REVEAL_LIMIT = 10;
export const PAYOUT_REVEAL_WINDOW_SECONDS = 3600;

export const PAYOUT_REVEALED = "hr_payroll.payout_account.revealed";
export const PAYOUT_REVEAL_FAILED = "hr_payroll.payout_account.reveal_failed";
export const PAYOUT_REVEAL_REFUSED = "hr_payroll.payout_account.reveal_refused";

/**
 * Wrong numbers only: an approver who types right is not slowed down. It is low
 * because every wrong number is a guess at a number the approver is not shown, and
 * a person who copies from the form rarely misses five times in an hour.
 */
export const PAYOUT_APPROVAL_MISMATCH_LIMIT = 5;
export const PAYOUT_APPROVAL_MISMATCH_WINDOW_SECONDS = 3600;

export const PAYOUT_APPROVE_MISMATCH =
  "hr_payroll.payout_account.approve_mismatch";
export const PAYOUT_APPROVE_REFUSED =
  "hr_payroll.payout_account.approve_refused";

const revealOrderKey = (tenantId: string) =>
  `hr_payroll:payout_reveal_order:${tenantId}`;

/**
 * Held to the end of a reveal's transaction, before the row is read. Reveals share
 * it, so they do not wait for each other.
 */
export async function lockRevealAgainstApprovals(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock_shared(
      hashtextextended(${revealOrderKey(tenantId)}, 0))
  `;
}

/**
 * Held to the end of an approval's transaction. So an approval sees every reveal
 * that ran before it, also one sent at the same time. One lock per tenant, because
 * one number can be on several rows and one person can have several logins.
 */
export async function lockRevealsForApproval(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${revealOrderKey(tenantId)}, 0))
  `;
}

type Limit = {
  lockName: string;
  counted: readonly string[];
  refusedAction: string;
  limit: number;
  windowSeconds: number;
  message: string;
};

/**
 * `null` when there is room, else the seconds until there is. The lock is held to
 * the end of the transaction, so a second request of the same login counts the row
 * the first one writes. The first refusal of a window is audited, not each one: a
 * client that keeps asking cannot fill the trail.
 */
async function refuseOverLimit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  rule: Limit
): Promise<number | null> {
  const login = actor.actorTenantUserId;
  const [first, second = first] = rule.counted;

  await tx`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`${rule.lockName}:${tenantId}:${login}`}, 0))
  `;
  const rows = (await tx`
    SELECT count(*) FILTER (WHERE action <> ${rule.refusedAction})::int AS used,
           count(*) FILTER (WHERE action = ${rule.refusedAction})::int AS refused,
           ceil(extract(epoch FROM
             min(created_at) FILTER (WHERE action <> ${rule.refusedAction})
             + make_interval(secs => ${rule.windowSeconds})
             - clock_timestamp()))::int AS retry_after
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND actor_tenant_user_id = ${login}
      AND module_key = ${HR_PAYROLL_MODULE_KEY}
      AND action IN (${first}, ${second}, ${rule.refusedAction})
      AND created_at > clock_timestamp()
                       - make_interval(secs => ${rule.windowSeconds})
  `) as { used: number; refused: number; retry_after: number | null }[];
  const { used, refused, retry_after } = rows[0]!;

  if (used < rule.limit) return null;

  if (refused === 0) {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: login,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action: rule.refusedAction,
      resourceType: "payout_account",
      severity: "warning",
      message: rule.message,
      attributes: {
        limit: rule.limit,
        windowSeconds: rule.windowSeconds
      },
      correlationId: actor.correlationId
    });
  }

  return Math.max(1, retry_after ?? 1);
}

export function refuseRevealOverLimit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor
): Promise<number | null> {
  return refuseOverLimit(tx, tenantId, actor, {
    lockName: "hr_payroll:payout_reveal",
    counted: [PAYOUT_REVEALED, PAYOUT_REVEAL_FAILED],
    refusedAction: PAYOUT_REVEAL_REFUSED,
    limit: PAYOUT_REVEAL_LIMIT,
    windowSeconds: PAYOUT_REVEAL_WINDOW_SECONDS,
    message: "Payout account reveals were refused: the limit is reached."
  });
}

/** Called before the number is compared, so a login over the limit learns nothing. */
export function refuseApprovalOverLimit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor
): Promise<number | null> {
  return refuseOverLimit(tx, tenantId, actor, {
    lockName: "hr_payroll:payout_approve",
    counted: [PAYOUT_APPROVE_MISMATCH],
    refusedAction: PAYOUT_APPROVE_REFUSED,
    limit: PAYOUT_APPROVAL_MISMATCH_LIMIT,
    windowSeconds: PAYOUT_APPROVAL_MISMATCH_WINDOW_SECONDS,
    message: "Payout account approvals were refused: the limit is reached."
  });
}
