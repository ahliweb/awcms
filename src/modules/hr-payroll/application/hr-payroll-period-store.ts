/**
 * The payroll calendar (Issue #957; `docs/awcms/hr-payroll.md` section 7.2):
 * dates and a status, no person and no amount. Locking a period has its own
 * permission and comes with the run lifecycle (Issue #960); the column, the
 * trigger and the rule that a locked period is closed are already in `sql/1151`.
 *
 * Issue #960 locks a period only when `ends_on` is today or earlier and every
 * earlier period that is not voided is locked. A locked period closes every date
 * before its end, so a lock on a far or mistyped period would close them all.
 */
import {
  encodeKeysetCursor,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type { PeriodInput } from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export const PERIOD_PAGE_SIZE = 50;

export type PeriodStatus = "open" | "locked" | "voided";

export type PayrollPeriod = PeriodInput & {
  id: string;
  status: PeriodStatus;
  createdAt: string;
  lockedAt: string | null;
  voidedAt: string | null;
  voidReasonCode: string | null;
};

type Row = {
  id: string;
  period_key: string;
  starts_on: string;
  ends_on: string;
  pay_date: string;
  status: PeriodStatus;
  created_at: Date;
  locked_at: Date | null;
  voided_at: Date | null;
  void_reason_code: string | null;
};

const COLUMNS = `id, period_key, starts_on::text AS starts_on,
  ends_on::text AS ends_on, pay_date::text AS pay_date, status, created_at,
  locked_at, voided_at, void_reason_code`;

function toPeriod(row: Row): PayrollPeriod {
  return {
    id: row.id,
    periodKey: row.period_key,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    payDate: row.pay_date,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    lockedAt: row.locked_at?.toISOString() ?? null,
    voidedAt: row.voided_at?.toISOString() ?? null,
    voidReasonCode: row.void_reason_code
  };
}

/**
 * Latest period first, voided ones included. A voided period and its replacement
 * may start on the same day, so the cursor carries the id too.
 */
export async function listPeriods(
  tx: Bun.SQL,
  tenantId: string,
  cursor?: KeysetCursor
): Promise<{ periods: PayrollPeriod[]; nextCursor: string | null }> {
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(COLUMNS)}
    FROM awcms_hr_payroll_periods
    WHERE tenant_id = ${tenantId}
      AND (${cursorAt}::timestamptz IS NULL
           OR (starts_on, id) < ((${cursorAt}::timestamptz AT TIME ZONE 'UTC')::date,
                                 ${cursorId}::uuid))
    ORDER BY starts_on DESC, id DESC
    LIMIT ${PERIOD_PAGE_SIZE}
  `) as Row[];
  const last = rows[rows.length - 1];

  return {
    periods: rows.map(toPeriod),
    nextCursor:
      rows.length === PERIOD_PAGE_SIZE && last
        ? encodeKeysetCursor(`${last.starts_on}T00:00:00.000000+00:00`, last.id)
        : null
  };
}

export type CreatePeriodResult =
  { outcome: "ok"; period: PayrollPeriod } | { outcome: "conflict" };

export async function createPeriod(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: PeriodInput
): Promise<CreatePeriodResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  // No conflict target: the key and the overlap constraint both count.
  const rows = (await tx`
    INSERT INTO awcms_hr_payroll_periods
      (tenant_id, period_key, starts_on, ends_on, pay_date)
    VALUES (${tenantId}, ${input.periodKey}, ${input.startsOn}::date,
            ${input.endsOn}::date, ${input.payDate}::date)
    ON CONFLICT DO NOTHING
    RETURNING ${tx.unsafe(COLUMNS)}
  `) as Row[];

  if (!rows[0]) return { outcome: "conflict" };

  const period = toPeriod(rows[0]);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.period.created",
    resourceType: "payroll_period",
    resourceId: period.id,
    severity: "info",
    message: "Payroll period created.",
    attributes: { periodKey: period.periodKey },
    correlationId: actor.correlationId
  });

  return { outcome: "ok", period };
}

export type VoidPeriodResult =
  | { outcome: "ok"; period: PayrollPeriod }
  | { outcome: "not_found" }
  | { outcome: "invalid_state"; status: PeriodStatus }
  | { outcome: "has_runs" };

/** Takes a mistyped, unused period out of the calendar. Only an open one, and for good. */
export async function voidPeriod(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  reasonCode: string
): Promise<VoidPeriodResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const found = (await tx`
    SELECT p.status,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs r
             WHERE r.tenant_id = p.tenant_id AND r.period_id = p.id
           ) AS has_runs
    FROM awcms_hr_payroll_periods p
    WHERE p.tenant_id = ${tenantId} AND p.id = ${id}
    FOR UPDATE OF p
  `) as { status: PeriodStatus; has_runs: boolean }[];

  if (!found[0]) return { outcome: "not_found" };
  if (found[0].status !== "open") {
    return { outcome: "invalid_state", status: found[0].status };
  }
  if (found[0].has_runs) return { outcome: "has_runs" };

  const rows = (await tx`
    UPDATE awcms_hr_payroll_periods
    SET status = 'voided', void_reason_code = ${reasonCode}
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(COLUMNS)}
  `) as Row[];
  const period = toPeriod(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.period.voided",
    resourceType: "payroll_period",
    resourceId: period.id,
    severity: "warning",
    message: "Payroll period voided.",
    attributes: { periodKey: period.periodKey, reasonCode },
    correlationId: actor.correlationId
  });

  return { outcome: "ok", period };
}
