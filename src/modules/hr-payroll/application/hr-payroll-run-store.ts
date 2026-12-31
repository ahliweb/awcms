/**
 * Reads of payroll runs, their lines and their events (Issue #957, Issue #960;
 * `docs/awcms/hr-payroll.md` sections 7.4 and 9). The steps of a run are in
 * `hr-payroll-run-lifecycle-store.ts`.
 *
 * The callers of every function record a sensitive read (`PAYROLL_READ_FUNCTION_IMPORTS`).
 * Amounts are decimal strings; an event has none.
 */
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import type { PayrollSodMode } from "../domain/hr-payroll-validation";

export const RUN_PAGE_SIZE = 50;
export const RUN_LINE_PAGE_SIZE = 100;
export const RUN_EVENT_PAGE_SIZE = 100;

export type PayrollRunStatus =
  | "draft"
  | "calculated"
  | "approved"
  | "finalized"
  | "paid"
  | "cancelled"
  | "reversed";

export type PayrollRunKind = "regular" | "off_cycle" | "reversal";

/** Null until the run was calculated. */
export type PayrollRunTotals = {
  gross: string;
  deductions: string;
  withholding: string;
  employerContributions: string;
  /** Overpayments set off in this run. Zero or less, except in a reversal. */
  recoveries: string;
  /** On a reversal: what was paid and has to come back. Not part of `net`. */
  claims: string;
  net: string;
};

export type PayrollRun = {
  id: string;
  periodId: string;
  runNo: number;
  kind: PayrollRunKind;
  currencyCode: string;
  status: PayrollRunStatus;
  sodMode: PayrollSodMode | null;
  calculationRevision: number;
  lineCount: number | null;
  employeeCount: number | null;
  totals: PayrollRunTotals | null;
  createdAt: string;
  createdBy: string;
  calculatedAt: string | null;
  calculatedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  finalizedAt: string | null;
  finalizedBy: string | null;
  paidAt: string | null;
  paidBy: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReasonCode: string | null;
  /** On a reversal: the run it undoes. */
  reversesRunId: string | null;
  /** On a reversal or a replacement: the first run of the chain it corrects. */
  correctsRunId: string | null;
  /** On a run that was undone. */
  reversedAt: string | null;
  reversedBy: string | null;
};

type RunRow = {
  id: string;
  period_id: string;
  run_no: number;
  kind: PayrollRunKind;
  currency_code: string;
  status: PayrollRunStatus;
  sod_mode: PayrollSodMode | null;
  calculation_revision: string;
  line_count: number | null;
  employee_count: number | null;
  gross_total: string | null;
  deduction_total: string | null;
  withholding_total: string | null;
  employer_total: string | null;
  recovery_total: string | null;
  claim_total: string | null;
  net_total: string | null;
  created_at: Date;
  created_by: string;
  calculated_at: Date | null;
  calculated_by: string | null;
  approved_at: Date | null;
  approved_by: string | null;
  finalized_at: Date | null;
  finalized_by: string | null;
  paid_at: Date | null;
  paid_by: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason_code: string | null;
  reverses_run_id: string | null;
  corrects_run_id: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
};

const RUN_COLUMNS = `r.id, r.period_id, r.run_no, r.kind, r.currency_code, r.status,
  r.sod_mode, r.calculation_revision::text AS calculation_revision, r.line_count,
  r.employee_count, r.gross_total::text AS gross_total,
  r.deduction_total::text AS deduction_total,
  r.withholding_total::text AS withholding_total,
  r.employer_total::text AS employer_total,
  r.recovery_total::text AS recovery_total, r.claim_total::text AS claim_total,
  r.net_total::text AS net_total,
  r.created_at, r.created_by, r.calculated_at, r.calculated_by, r.approved_at,
  r.approved_by, r.finalized_at, r.finalized_by, r.paid_at, r.paid_by,
  r.cancelled_at, r.cancelled_by, r.cancel_reason_code, r.reverses_run_id,
  r.corrects_run_id, r.reversed_at, r.reversed_by`;

function toRun(row: RunRow): PayrollRun {
  return {
    id: row.id,
    periodId: row.period_id,
    runNo: row.run_no,
    kind: row.kind,
    currencyCode: row.currency_code,
    status: row.status,
    sodMode: row.sod_mode,
    calculationRevision: Number(row.calculation_revision),
    lineCount: row.line_count,
    employeeCount: row.employee_count,
    // The CHECK of `sql/1154` keeps the seven together.
    totals:
      row.gross_total === null
        ? null
        : {
            gross: row.gross_total,
            deductions: row.deduction_total!,
            withholding: row.withholding_total!,
            employerContributions: row.employer_total!,
            recoveries: row.recovery_total!,
            claims: row.claim_total!,
            net: row.net_total!
          },
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    calculatedAt: row.calculated_at?.toISOString() ?? null,
    calculatedBy: row.calculated_by,
    approvedAt: row.approved_at?.toISOString() ?? null,
    approvedBy: row.approved_by,
    finalizedAt: row.finalized_at?.toISOString() ?? null,
    finalizedBy: row.finalized_by,
    paidAt: row.paid_at?.toISOString() ?? null,
    paidBy: row.paid_by,
    cancelledAt: row.cancelled_at?.toISOString() ?? null,
    cancelledBy: row.cancelled_by,
    cancelReasonCode: row.cancel_reason_code,
    reversesRunId: row.reverses_run_id,
    correctsRunId: row.corrects_run_id,
    reversedAt: row.reversed_at?.toISOString() ?? null,
    reversedBy: row.reversed_by
  };
}

/** Newest first, optionally of one period, keyset paginated. */
export async function listRuns(
  tx: Bun.SQL,
  tenantId: string,
  filters: { periodId?: string },
  cursor?: KeysetCursor
): Promise<{ runs: PayrollRun[]; nextCursor: string | null }> {
  const periodId = filters.periodId ?? null;
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(RUN_COLUMNS)},
           ${tx.unsafe(utcMicrosecondTextSql("r.created_at"))} AS cursor_at
    FROM awcms_hr_payroll_runs r
    WHERE r.tenant_id = ${tenantId}
      AND (${periodId}::uuid IS NULL OR r.period_id = ${periodId}::uuid)
      AND (${cursorAt}::timestamptz IS NULL
           OR (r.created_at, r.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${RUN_PAGE_SIZE}
  `) as (RunRow & { cursor_at: string })[];
  const last = rows[rows.length - 1];

  return {
    runs: rows.map(toRun),
    nextCursor:
      rows.length === RUN_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

export async function getRun(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<PayrollRun | null> {
  const rows = (await tx`
    SELECT ${tx.unsafe(RUN_COLUMNS)}
    FROM awcms_hr_payroll_runs r
    WHERE r.tenant_id = ${tenantId} AND r.id = ${id}
  `) as RunRow[];

  return rows[0] ? toRun(rows[0]) : null;
}

export type PayrollRunEvent = {
  id: string;
  seq: number;
  fromStatus: PayrollRunStatus | null;
  toStatus: PayrollRunStatus;
  calculationRevision: number;
  sodMode: PayrollSodMode | null;
  /** Of a cancelled run. */
  reasonCode: string | null;
  occurredAt: string;
  actedBy: string;
};

type EventRow = {
  id: string;
  seq: number;
  from_status: PayrollRunStatus | null;
  to_status: PayrollRunStatus;
  calculation_revision: string;
  sod_mode: PayrollSodMode | null;
  reason_code: string | null;
  occurred_at: Date;
  actor_tenant_user_id: string;
  cursor_at: string;
};

/**
 * Every step of a run in the order it was taken. Null when the run does not exist. The
 * order is the number of the event, so the cursor counts by its id and not by its time.
 */
export async function listRunEvents(
  tx: Bun.SQL,
  tenantId: string,
  runId: string,
  cursor?: KeysetCursor
): Promise<{ events: PayrollRunEvent[]; nextCursor: string | null } | null> {
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT e.id, e.seq, e.from_status, e.to_status,
           e.calculation_revision::text AS calculation_revision, e.sod_mode,
           e.reason_code, e.occurred_at, e.actor_tenant_user_id,
           ${tx.unsafe(utcMicrosecondTextSql("e.occurred_at"))} AS cursor_at
    FROM awcms_hr_payroll_run_events e
    WHERE e.tenant_id = ${tenantId} AND e.run_id = ${runId}
      AND (${cursorId}::uuid IS NULL
           OR e.seq > (SELECT c.seq FROM awcms_hr_payroll_run_events c
                       WHERE c.tenant_id = e.tenant_id AND c.run_id = e.run_id
                         AND c.id = ${cursorId}::uuid))
    ORDER BY e.seq
    LIMIT ${RUN_EVENT_PAGE_SIZE}
  `) as EventRow[];

  // A run has an event from its first moment.
  if (rows.length === 0 && !(await getRun(tx, tenantId, runId))) return null;

  const last = rows[rows.length - 1];

  return {
    events: rows.map((row) => ({
      id: row.id,
      seq: row.seq,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      calculationRevision: Number(row.calculation_revision),
      sodMode: row.sod_mode,
      reasonCode: row.reason_code,
      occurredAt: row.occurred_at.toISOString(),
      actedBy: row.actor_tenant_user_id
    })),
    nextCursor:
      rows.length === RUN_EVENT_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

export type PayrollRunLine = {
  id: string;
  employmentId: string;
  elementKind:
    | "earning"
    | "deduction"
    | "withholding"
    | "employer_contribution"
    | "recovery";
  elementCode: string;
  /**
   * The kind says in which direction it counts. Negative on a `recovery` line and on
   * a line that negates another one.
   */
  amount: string;
  basis: string;
  workedMinutes: number | null;
  units: string | null;
  deductionTypeId: string | null;
  evidenceRef: string | null;
  compensationId: string | null;
  /** On a line of a reversal: the line it negates. */
  reversesLineId: string | null;
  /** On a line that takes back an overpayment: the claim, and what is left of it. */
  recoversLineId: string | null;
  recoveryRemaining: string | null;
  createdAt: string;
  createdBy: string;
};

type LineRow = {
  id: string;
  employment_id: string;
  element_kind: PayrollRunLine["elementKind"];
  element_code: string;
  amount: string;
  basis: string;
  worked_minutes: number | null;
  units: string | null;
  deduction_type_id: string | null;
  evidence_ref: string | null;
  compensation_id: string | null;
  reverses_line_id: string | null;
  recovers_line_id: string | null;
  recovery_remaining: string | null;
  created_at: Date;
  created_by: string;
  cursor_at: string;
};

/**
 * The lines in the order they were written. Null when the run does not exist. A line
 * that was removed is kept in the table and left out here: it pays nobody.
 */
export async function listRunLines(
  tx: Bun.SQL,
  tenantId: string,
  runId: string,
  cursor?: KeysetCursor
): Promise<{ lines: PayrollRunLine[]; nextCursor: string | null } | null> {
  const runs = (await tx`
    SELECT 1 FROM awcms_hr_payroll_runs
    WHERE tenant_id = ${tenantId} AND id = ${runId}
  `) as unknown[];

  if (runs.length === 0) return null;

  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT l.id, l.employment_id, l.element_kind, l.element_code,
           l.amount::text AS amount, l.basis, l.worked_minutes,
           l.units::text AS units, l.deduction_type_id, l.evidence_ref,
           l.compensation_id, l.reverses_line_id, l.recovers_line_id,
           l.recovery_remaining::text AS recovery_remaining, l.created_at,
           l.created_by,
           ${tx.unsafe(utcMicrosecondTextSql("l.created_at"))} AS cursor_at
    FROM awcms_hr_payroll_run_lines l
    WHERE l.tenant_id = ${tenantId} AND l.run_id = ${runId}
      AND l.removed_at IS NULL
      AND (${cursorAt}::timestamptz IS NULL
           OR (l.created_at, l.id) > (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY l.created_at, l.id
    LIMIT ${RUN_LINE_PAGE_SIZE}
  `) as LineRow[];
  const last = rows[rows.length - 1];

  return {
    lines: rows.map((row) => ({
      id: row.id,
      employmentId: row.employment_id,
      elementKind: row.element_kind,
      elementCode: row.element_code,
      amount: row.amount,
      basis: row.basis,
      workedMinutes: row.worked_minutes,
      units: row.units,
      deductionTypeId: row.deduction_type_id,
      evidenceRef: row.evidence_ref,
      compensationId: row.compensation_id,
      reversesLineId: row.reverses_line_id,
      recoversLineId: row.recovers_line_id,
      recoveryRemaining: row.recovery_remaining,
      createdAt: row.created_at.toISOString(),
      createdBy: row.created_by
    })),
    nextCursor:
      rows.length === RUN_LINE_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}
