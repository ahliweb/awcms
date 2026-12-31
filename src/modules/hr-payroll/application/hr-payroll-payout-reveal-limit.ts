/**
 * How many account numbers one login may open (Issue #959, ADR-0137 section 4).
 *
 * The count is the audit trail itself: every reveal writes a row, whether it
 * succeeded or the stored value could not be opened, and `awcms_app` can neither
 * change nor delete one. So there is no second counter to keep in step, and none
 * the web process could reset. The shared limiter is not enough here: without Redis
 * it counts per process, and it can be set to report only.
 *
 * It counts per login and tenant. A person with two logins has it twice.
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
 * `null` when there is room, else the seconds until there is. The lock is held to
 * the end of the transaction, so a second request of the same login counts the row
 * the first one writes. The first refusal of a window is audited, not each one: a
 * client that keeps asking cannot fill the trail.
 */
export async function refuseRevealOverLimit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor
): Promise<number | null> {
  const login = actor.actorTenantUserId;

  await tx`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`hr_payroll:payout_reveal:${tenantId}:${login}`}, 0))
  `;
  const rows = (await tx`
    SELECT count(*) FILTER (WHERE action <> ${PAYOUT_REVEAL_REFUSED})::int AS used,
           count(*) FILTER (WHERE action = ${PAYOUT_REVEAL_REFUSED})::int AS refused,
           ceil(extract(epoch FROM
             min(created_at) FILTER (WHERE action <> ${PAYOUT_REVEAL_REFUSED})
             + make_interval(secs => ${PAYOUT_REVEAL_WINDOW_SECONDS})
             - clock_timestamp()))::int AS retry_after
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND actor_tenant_user_id = ${login}
      AND module_key = ${HR_PAYROLL_MODULE_KEY}
      AND action IN (${PAYOUT_REVEALED}, ${PAYOUT_REVEAL_FAILED}, ${PAYOUT_REVEAL_REFUSED})
      AND created_at > clock_timestamp()
                       - make_interval(secs => ${PAYOUT_REVEAL_WINDOW_SECONDS})
  `) as { used: number; refused: number; retry_after: number | null }[];
  const { used, refused, retry_after } = rows[0]!;

  if (used < PAYOUT_REVEAL_LIMIT) return null;

  if (refused === 0) {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: login,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action: PAYOUT_REVEAL_REFUSED,
      resourceType: "payout_account",
      severity: "warning",
      message: "Payout account reveals were refused: the limit is reached.",
      attributes: {
        limit: PAYOUT_REVEAL_LIMIT,
        windowSeconds: PAYOUT_REVEAL_WINDOW_SECONDS
      },
      correlationId: actor.correlationId
    });
  }

  return Math.max(1, retry_after ?? 1);
}
