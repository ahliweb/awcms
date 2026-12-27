/**
 * The payroll calendar (Issue #957; `docs/awcms/hr-payroll.md` section 7.2):
 * dates and a status, no person and no amount. Locking a period has its own
 * permission and comes with the run lifecycle (Issue #960); the column, the
 * trigger and the rule that a locked period is closed are already in `sql/1151`.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type { PeriodInput } from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export const PERIOD_PAGE_SIZE = 50;

export type PayrollPeriod = PeriodInput & {
  id: string;
  status: "open" | "locked";
  createdAt: string;
  lockedAt: string | null;
};

type Row = {
  id: string;
  period_key: string;
  starts_on: string;
  ends_on: string;
  pay_date: string;
  status: "open" | "locked";
  created_at: Date;
  locked_at: Date | null;
};

const COLUMNS = `id, period_key, starts_on::text AS starts_on,
  ends_on::text AS ends_on, pay_date::text AS pay_date, status, created_at,
  locked_at`;

function toPeriod(row: Row): PayrollPeriod {
  return {
    id: row.id,
    periodKey: row.period_key,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    payDate: row.pay_date,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    lockedAt: row.locked_at?.toISOString() ?? null
  };
}

/**
 * Latest period first. Periods of a tenant never overlap, so the first day of the
 * last row is an exact cursor.
 */
export async function listPeriods(
  tx: Bun.SQL,
  tenantId: string,
  startsBefore: string | null
): Promise<{ periods: PayrollPeriod[]; nextCursor: string | null }> {
  const rows = (await tx`
    SELECT ${tx.unsafe(COLUMNS)}
    FROM awcms_hr_payroll_periods
    WHERE tenant_id = ${tenantId}
      AND (${startsBefore}::date IS NULL OR starts_on < ${startsBefore}::date)
    ORDER BY starts_on DESC
    LIMIT ${PERIOD_PAGE_SIZE}
  `) as Row[];

  return {
    periods: rows.map(toPeriod),
    nextCursor:
      rows.length === PERIOD_PAGE_SIZE ? rows[rows.length - 1]!.starts_on : null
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
