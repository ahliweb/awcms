/**
 * Payslips and their correction notes (Issue #961, ADR-0132;
 * `docs/awcms/hr-payroll.md` sections 7.6 and 13).
 *
 * The database derives a payslip when its run is finalized and releases it when the
 * payment is recorded (`sql/2000`); nothing here writes a figure.
 *
 * Two kinds of reader, two sets of functions:
 *
 *   * `listOwnPayslips`, `getOwnPayslip`, `acknowledgeOwnPayslip` are bound to the
 *     login linked to the employment NOW and to a released payslip. A payslip that
 *     is another person's, not released or absent is the same "not there", and no
 *     argument widens the query. A re-link of the employment moves ownership with it.
 *   * `listPayslipsOfRun`, `getPayslip`, `exportRunPayslips` read anybody's; their
 *     callers record a sensitive read (`PAYROLL_READ_FUNCTION_IMPORTS`).
 *
 * Amounts are decimal strings. No amount and no note text reaches an audit row.
 */
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { MAX_RUN_EMPLOYEES } from "../domain/hr-payroll-run-calculation";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export const PAYSLIP_PAGE_SIZE = 50;

export type PayslipTotals = {
  gross: string;
  deductions: string;
  withholding: string;
  employerContributions: string;
  /** Overpayments set off in this run. Zero or less. */
  recoveries: string;
  net: string;
};

type PayslipBase = {
  id: string;
  periodKey: string;
  periodStartsOn: string;
  periodEndsOn: string;
  payDate: string;
  currencyCode: string;
  totals: PayslipTotals;
  /** Null until the payment of the run is recorded. */
  releasedAt: string | null;
  acknowledgedAt: string | null;
  /** The run was undone after this payslip was derived. */
  runReversed: boolean;
};

export type OwnPayslip = PayslipBase;

export type PayslipLine = {
  elementKind: string;
  elementCode: string;
  amount: string;
  basis: string;
  workedMinutes: number | null;
  units: string | null;
  /** Of an overpayment set off by this line: what is still open today. */
  claimOpenNow: string | null;
};

export type OwnPayslipDetail = OwnPayslip & {
  lines: PayslipLine[];
  notes: { id: string; note: string; createdAt: string }[];
};

export type Payslip = PayslipBase & {
  runId: string;
  employmentId: string;
  derivedAt: string;
};

export type PayslipDetail = Payslip & {
  notes: {
    id: string;
    note: string;
    createdAt: string;
    createdBy: string;
  }[];
};

type PayslipRow = {
  id: string;
  run_id: string;
  employment_id: string;
  currency_code: string;
  gross_total: string;
  deduction_total: string;
  withholding_total: string;
  employer_total: string;
  recovery_total: string;
  net_total: string;
  derived_at: Date;
  released_at: Date | null;
  acknowledged_at: Date | null;
  run_status: string;
  period_key: string;
  starts_on: string;
  ends_on: string;
  pay_date: string;
  cursor_at: string;
};

/** The columns of a payslip with its run and period; `cursor` is the keyset column. */
function selection(cursor: "s.derived_at" | "s.released_at"): string {
  return `
    s.id, s.run_id, s.employment_id, s.currency_code,
    s.gross_total::text AS gross_total,
    s.deduction_total::text AS deduction_total,
    s.withholding_total::text AS withholding_total,
    s.employer_total::text AS employer_total,
    s.recovery_total::text AS recovery_total,
    s.net_total::text AS net_total,
    s.derived_at, s.released_at, s.acknowledged_at,
    r.status AS run_status, p.period_key,
    p.starts_on::text AS starts_on, p.ends_on::text AS ends_on,
    p.pay_date::text AS pay_date,
    ${utcMicrosecondTextSql(cursor)} AS cursor_at`;
}

const JOINS = `
  JOIN awcms_hr_payroll_runs r
    ON r.tenant_id = s.tenant_id AND r.id = s.run_id
  JOIN awcms_hr_payroll_periods p
    ON p.tenant_id = r.tenant_id AND p.id = r.period_id`;

/** Bound to the caller: the live employment whose login is theirs now. */
const OWNED = `
  JOIN awcms_hr_employments e
    ON e.tenant_id = s.tenant_id AND e.id = s.employment_id
   AND e.deleted_at IS NULL`;

function toBase(row: PayslipRow): PayslipBase {
  return {
    id: row.id,
    periodKey: row.period_key,
    periodStartsOn: row.starts_on,
    periodEndsOn: row.ends_on,
    payDate: row.pay_date,
    currencyCode: row.currency_code,
    totals: {
      gross: row.gross_total,
      deductions: row.deduction_total,
      withholding: row.withholding_total,
      employerContributions: row.employer_total,
      recoveries: row.recovery_total,
      net: row.net_total
    },
    releasedAt: row.released_at?.toISOString() ?? null,
    acknowledgedAt: row.acknowledged_at?.toISOString() ?? null,
    runReversed: row.run_status === "reversed"
  };
}

function toPayslip(row: PayslipRow): Payslip {
  return {
    ...toBase(row),
    runId: row.run_id,
    employmentId: row.employment_id,
    derivedAt: row.derived_at.toISOString()
  };
}

function nextCursorOf(rows: readonly PayslipRow[]): string | null {
  const last = rows[rows.length - 1];

  return rows.length === PAYSLIP_PAGE_SIZE && last
    ? encodeKeysetCursor(last.cursor_at, last.id)
    : null;
}

async function readOwnRow(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  id: string
): Promise<PayslipRow | undefined> {
  const rows = (await tx`
    SELECT ${tx.unsafe(selection("s.released_at"))}
    FROM awcms_hr_payslips s
    ${tx.unsafe(JOINS)}
    ${tx.unsafe(OWNED)} AND e.tenant_user_id = ${tenantUserId}
    WHERE s.tenant_id = ${tenantId} AND s.id = ${id}
      AND s.released_at IS NOT NULL
  `) as PayslipRow[];

  return rows[0];
}

/** The caller's own released payslips, newest payment first. */
export async function listOwnPayslips(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  cursor?: KeysetCursor
): Promise<{ payslips: OwnPayslip[]; nextCursor: string | null }> {
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(selection("s.released_at"))}
    FROM awcms_hr_payslips s
    ${tx.unsafe(JOINS)}
    ${tx.unsafe(OWNED)} AND e.tenant_user_id = ${tenantUserId}
    WHERE s.tenant_id = ${tenantId} AND s.released_at IS NOT NULL
      AND (${cursorAt}::timestamptz IS NULL
           OR (s.released_at, s.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY s.released_at DESC, s.id DESC
    LIMIT ${PAYSLIP_PAGE_SIZE}
  `) as PayslipRow[];

  return { payslips: rows.map(toBase), nextCursor: nextCursorOf(rows) };
}

/** One of the caller's own released payslips with every line and note, or null. */
export async function getOwnPayslip(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  id: string
): Promise<OwnPayslipDetail | null> {
  const row = await readOwnRow(tx, tenantId, tenantUserId, id);

  if (!row) return null;

  const lines = (await tx`
    SELECT l.element_kind, l.element_code, l.amount::text AS amount, l.basis,
           l.worked_minutes, l.units::text AS units,
           CASE WHEN l.recovers_line_id IS NOT NULL THEN
             awcms_hr_payroll_claim_rest(
               l.tenant_id, l.recovers_line_id, NULL, NULL)::text
           END AS claim_open_now
    FROM awcms_hr_payroll_run_lines l
    WHERE l.tenant_id = ${tenantId} AND l.run_id = ${row.run_id}
      AND l.employment_id = ${row.employment_id} AND l.removed_at IS NULL
    ORDER BY l.created_at, l.id
  `) as {
    element_kind: string;
    element_code: string;
    amount: string;
    basis: string;
    worked_minutes: number | null;
    units: string | null;
    claim_open_now: string | null;
  }[];
  const notes = (await tx`
    SELECT id, correction_note, noted_at FROM awcms_hr_payslip_notes
    WHERE tenant_id = ${tenantId} AND payslip_id = ${id}
    ORDER BY noted_at, id
  `) as { id: string; correction_note: string; noted_at: Date }[];

  return {
    ...toBase(row),
    lines: lines.map((line) => ({
      elementKind: line.element_kind,
      elementCode: line.element_code,
      amount: line.amount,
      basis: line.basis,
      workedMinutes: line.worked_minutes,
      units: line.units,
      claimOpenNow: line.claim_open_now
    })),
    notes: notes.map((entry) => ({
      id: entry.id,
      note: entry.correction_note,
      createdAt: entry.noted_at.toISOString()
    }))
  };
}

/** What an acknowledgement answers: no amount. */
export type PayslipAcknowledgement = {
  masked: true;
  id: string;
  releasedAt: string;
  acknowledgedAt: string;
};

/**
 * Idempotent by itself: an acknowledged payslip answers with the first stamp, and
 * only the request that wrote it is audited. Null when the payslip is not the
 * caller's released one.
 */
export async function acknowledgeOwnPayslip(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string
): Promise<PayslipAcknowledgement | null> {
  let row = await readOwnRow(tx, tenantId, actor.actorTenantUserId, id);

  if (!row) return null;

  if (!row.acknowledged_at) {
    await setPayrollActor(tx, actor.actorTenantUserId);
    const written = (await tx`
      UPDATE awcms_hr_payslips SET acknowledged_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${id} AND acknowledged_at IS NULL
      RETURNING id
    `) as unknown[];

    if (written.length > 0) {
      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: actor.actorTenantUserId,
        moduleKey: HR_PAYROLL_MODULE_KEY,
        action: "hr_payroll.payslip.acknowledged",
        resourceType: "payslip",
        resourceId: id,
        severity: "info",
        message: "Payslip acknowledged by its employee.",
        correlationId: actor.correlationId
      });
    }

    row = await readOwnRow(tx, tenantId, actor.actorTenantUserId, id);

    if (!row) return null;
  }

  return {
    masked: true,
    id: row.id,
    releasedAt: row.released_at!.toISOString(),
    acknowledgedAt: row.acknowledged_at!.toISOString()
  };
}

/** The payslips of one run, totals only. Null when the run does not exist. */
export async function listPayslipsOfRun(
  tx: Bun.SQL,
  tenantId: string,
  runId: string,
  cursor?: KeysetCursor
): Promise<{ payslips: Payslip[]; nextCursor: string | null } | null> {
  const runs = (await tx`
    SELECT 1 FROM awcms_hr_payroll_runs
    WHERE tenant_id = ${tenantId} AND id = ${runId}
  `) as unknown[];

  if (runs.length === 0) return null;

  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(selection("s.derived_at"))}
    FROM awcms_hr_payslips s
    ${tx.unsafe(JOINS)}
    WHERE s.tenant_id = ${tenantId} AND s.run_id = ${runId}
      AND (${cursorAt}::timestamptz IS NULL
           OR (s.derived_at, s.id) > (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY s.derived_at, s.id
    LIMIT ${PAYSLIP_PAGE_SIZE}
  `) as PayslipRow[];

  return { payslips: rows.map(toPayslip), nextCursor: nextCursorOf(rows) };
}

/** Any payslip, totals and notes, or null. The lines stay behind `run_lines.read`. */
export async function getPayslip(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<PayslipDetail | null> {
  const rows = (await tx`
    SELECT ${tx.unsafe(selection("s.derived_at"))}
    FROM awcms_hr_payslips s
    ${tx.unsafe(JOINS)}
    WHERE s.tenant_id = ${tenantId} AND s.id = ${id}
  `) as PayslipRow[];

  if (!rows[0]) return null;

  const notes = (await tx`
    SELECT id, correction_note, noted_at, noted_by FROM awcms_hr_payslip_notes
    WHERE tenant_id = ${tenantId} AND payslip_id = ${id}
    ORDER BY noted_at, id
  `) as {
    id: string;
    correction_note: string;
    noted_at: Date;
    noted_by: string;
  }[];

  return {
    ...toPayslip(rows[0]),
    notes: notes.map((entry) => ({
      id: entry.id,
      note: entry.correction_note,
      createdAt: entry.noted_at.toISOString(),
      createdBy: entry.noted_by
    }))
  };
}

/**
 * Every payslip of one run, for the export. A run pays at most
 * `MAX_RUN_EMPLOYEES`; more than that is refused rather than cut short.
 */
export async function exportRunPayslips(
  tx: Bun.SQL,
  tenantId: string,
  runId: string
): Promise<
  | { outcome: "ok"; payslips: Payslip[] }
  | { outcome: "not_found" }
  | { outcome: "too_large" }
> {
  const runs = (await tx`
    SELECT 1 FROM awcms_hr_payroll_runs
    WHERE tenant_id = ${tenantId} AND id = ${runId}
  `) as unknown[];

  if (runs.length === 0) return { outcome: "not_found" };

  const rows = (await tx`
    SELECT ${tx.unsafe(selection("s.derived_at"))}
    FROM awcms_hr_payslips s
    ${tx.unsafe(JOINS)}
    WHERE s.tenant_id = ${tenantId} AND s.run_id = ${runId}
    ORDER BY s.derived_at, s.id
    LIMIT ${MAX_RUN_EMPLOYEES + 1}
  `) as PayslipRow[];

  return rows.length > MAX_RUN_EMPLOYEES
    ? { outcome: "too_large" }
    : { outcome: "ok", payslips: rows.map(toPayslip) };
}

/** The cap of `sql/2000`. */
export const MAX_PAYSLIP_NOTES = 20;

export type AddPayslipNoteResult =
  | { outcome: "ok"; note: { id: string; createdAt: string } }
  | { outcome: "not_found" }
  | { outcome: "not_released" }
  | { outcome: "own_payslip" }
  | { outcome: "limit_reached" };

/** Appends a correction note. The payslip does not change. */
export async function addPayslipNote(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  payslipId: string,
  note: string,
  stepUp: "satisfied" | "not_enrolled"
): Promise<AddPayslipNoteResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "shared");

  // The row lock serialises the writers of one payslip, as the trigger does.
  const payslips = (await tx`
    SELECT employment_id, released_at FROM awcms_hr_payslips
    WHERE tenant_id = ${tenantId} AND id = ${payslipId}
    FOR UPDATE
  `) as { employment_id: string; released_at: Date | null }[];
  const payslip = payslips[0];

  if (!payslip) return { outcome: "not_found" };
  if (!payslip.released_at) return { outcome: "not_released" };

  const [checks] = (await tx`
    SELECT awcms_hr_payroll_is_payee(
             ${tenantId}::uuid, ${actor.actorTenantUserId}::uuid,
             ${payslip.employment_id}::uuid) AS own,
           (SELECT count(*)::int FROM awcms_hr_payslip_notes
             WHERE tenant_id = ${tenantId} AND payslip_id = ${payslipId}) AS notes
  `) as { own: boolean; notes: number }[];

  if (checks!.own) return { outcome: "own_payslip" };
  if (checks!.notes >= MAX_PAYSLIP_NOTES) return { outcome: "limit_reached" };

  const [row] = (await tx`
    INSERT INTO awcms_hr_payslip_notes (tenant_id, payslip_id, correction_note)
    VALUES (${tenantId}, ${payslipId}, ${note})
    RETURNING id, noted_at
  `) as { id: string; noted_at: Date }[];

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.payslip.note_added",
    resourceType: "payslip",
    resourceId: payslipId,
    severity: "warning",
    // Ids only: the text of the note is about a person's pay.
    message: "A correction note was added to a payslip.",
    attributes: { noteId: row!.id, stepUp },
    correlationId: actor.correlationId
  });

  return {
    outcome: "ok",
    note: { id: row!.id, createdAt: row!.noted_at.toISOString() }
  };
}
