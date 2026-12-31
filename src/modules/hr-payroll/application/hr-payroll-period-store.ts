/**
 * The payroll calendar (Issue #957, Issue #960; `docs/awcms/hr-payroll.md` section 7.2):
 * dates and a status, no person and no amount.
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

export type LockPeriodResult =
  | { outcome: "ok"; period: PayrollPeriod }
  | { outcome: "not_found" }
  | { outcome: "invalid_state"; status: PeriodStatus }
  | { outcome: "not_ended" }
  | { outcome: "earlier_open" }
  | { outcome: "open_runs" }
  | { outcome: "worked_on_a_run" };

/**
 * Closes a period for good. A locked period closes every date before its end, so it must
 * have ended, in the time zone of the tenant, and every earlier period must be locked or
 * voided. Every run in it has to be finished: a finalized run that was not paid counts as
 * open, a finalized reversal does not. In strict mode the person who locks took no step in
 * a run of the period (finding PS-15).
 *
 * The database itself refuses only a lock with a draft, calculated or approved run and a
 * lock of a period that is not open. The other conditions are checked here, under the lock
 * that every new run and every new period waits for.
 */
export async function lockPeriod(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  stepUp: "satisfied" | "not_enrolled"
): Promise<LockPeriodResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const found = (await tx`
    SELECT p.status,
           p.ends_on > awcms_hr_payroll_today(p.tenant_id) AS not_ended,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_periods o
             WHERE o.tenant_id = p.tenant_id AND o.status = 'open'
               AND o.starts_on < p.starts_on
           ) AS earlier_open,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs r
             WHERE r.tenant_id = p.tenant_id AND r.period_id = p.id
               AND (r.status IN ('draft', 'calculated', 'approved')
                    OR (r.status = 'finalized' AND r.kind <> 'reversal'))
           ) AS open_runs,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs r
             CROSS JOIN (SELECT ${actor.actorTenantUserId}::uuid AS id) a
             WHERE r.tenant_id = p.tenant_id AND r.period_id = p.id
               AND (awcms_hr_payroll_sod_mode(p.tenant_id) <> 'relaxed'
                    OR r.sod_mode = 'strict')
               AND (awcms_hr_payroll_run_prepared_by(
                      r.tenant_id, r.id, r.calculated_by, a.id)
                    OR awcms_hr_payroll_same_person(r.tenant_id, a.id, r.approved_by)
                    OR awcms_hr_payroll_same_person(r.tenant_id, a.id, r.finalized_by)
                    OR awcms_hr_payroll_same_person(r.tenant_id, a.id, r.paid_by))
           ) AS worked_on_a_run
    FROM awcms_hr_payroll_periods p
    WHERE p.tenant_id = ${tenantId} AND p.id = ${id}
    FOR UPDATE OF p
  `) as {
    status: PeriodStatus;
    not_ended: boolean;
    earlier_open: boolean;
    open_runs: boolean;
    worked_on_a_run: boolean;
  }[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };
  if (current.status !== "open") {
    return { outcome: "invalid_state", status: current.status };
  }
  if (current.worked_on_a_run) return { outcome: "worked_on_a_run" };
  if (current.not_ended) return { outcome: "not_ended" };
  if (current.earlier_open) return { outcome: "earlier_open" };
  if (current.open_runs) return { outcome: "open_runs" };

  const rows = (await tx`
    UPDATE awcms_hr_payroll_periods SET status = 'locked'
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(COLUMNS)}
  `) as Row[];
  const period = toPeriod(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.period.locked",
    resourceType: "payroll_period",
    resourceId: period.id,
    severity: "critical",
    message: "Payroll period locked.",
    attributes: { periodKey: period.periodKey, stepUp },
    correlationId: actor.correlationId
  });

  return { outcome: "ok", period };
}
