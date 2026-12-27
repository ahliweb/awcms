/**
 * Compensation versions (Issue #957; `docs/awcms/hr-payroll.md` section 7.1).
 *
 * Every rule here is also a trigger or a constraint of `sql/1151`. The checks in
 * this file exist to answer with the right status code; the database is what
 * holds. Person comparisons use the same database functions as the triggers, so
 * the two cannot disagree about who is the same person.
 *
 * `listCompensation` returns no amount. `getCompensation` does, and its only
 * caller records a sensitive read (`PAYROLL_READ_FUNCTION_IMPORTS`).
 */
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type {
  CompensationProposal,
  CompensationStatus,
  PayBasis
} from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export const COMPENSATION_PAGE_SIZE = 50;

/** A version without its amount. */
export type CompensationSummary = {
  id: string;
  employmentId: string;
  /** Counts up per employment. Of two versions with one date, the higher is in force. */
  version: number;
  effectiveFrom: string;
  payBasis: PayBasis;
  currencyCode: string;
  reasonCode: string | null;
  status: CompensationStatus;
  proposedAt: string;
  proposedBy: string;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectedAt: string | null;
  rejectedBy: string | null;
};

export type Compensation = CompensationSummary & { baseAmount: string };

type Row = {
  id: string;
  employment_id: string;
  version: number;
  effective_from: string;
  pay_basis: PayBasis;
  currency_code: string;
  reason_code: string | null;
  status: CompensationStatus;
  proposed_at: Date;
  proposed_by: string;
  approved_at: Date | null;
  approved_by: string | null;
  rejected_at: Date | null;
  rejected_by: string | null;
};

const SUMMARY_COLUMNS = `c.id, c.employment_id, c.version,
  c.effective_from::text AS effective_from, c.pay_basis, c.currency_code,
  c.reason_code, c.status, c.proposed_at, c.proposed_by, c.approved_at,
  c.approved_by, c.rejected_at, c.rejected_by`;

function toSummary(row: Row): CompensationSummary {
  return {
    id: row.id,
    employmentId: row.employment_id,
    version: row.version,
    effectiveFrom: row.effective_from,
    payBasis: row.pay_basis,
    currencyCode: row.currency_code,
    reasonCode: row.reason_code,
    status: row.status,
    proposedAt: row.proposed_at.toISOString(),
    proposedBy: row.proposed_by,
    approvedAt: row.approved_at?.toISOString() ?? null,
    approvedBy: row.approved_by,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
    rejectedBy: row.rejected_by
  };
}

/** Newest proposal first, keyset paginated. No amount, on purpose. */
export async function listCompensation(
  tx: Bun.SQL,
  tenantId: string,
  filters: { employmentId?: string; status?: CompensationStatus },
  cursor?: KeysetCursor
): Promise<{ compensation: CompensationSummary[]; nextCursor: string | null }> {
  const employmentId = filters.employmentId ?? null;
  const status = filters.status ?? null;
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(SUMMARY_COLUMNS)},
           ${tx.unsafe(utcMicrosecondTextSql("c.proposed_at"))} AS cursor_at
    FROM awcms_hr_compensation c
    WHERE c.tenant_id = ${tenantId}
      AND (${employmentId}::uuid IS NULL OR c.employment_id = ${employmentId}::uuid)
      AND (${status}::text IS NULL OR c.status = ${status}::text)
      AND (${cursorAt}::timestamptz IS NULL
           OR (c.proposed_at, c.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY c.proposed_at DESC, c.id DESC
    LIMIT ${COMPENSATION_PAGE_SIZE}
  `) as (Row & { cursor_at: string })[];
  const last = rows[rows.length - 1];

  return {
    compensation: rows.map(toSummary),
    nextCursor:
      rows.length === COMPENSATION_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

/** One version WITH its amount. The caller records the sensitive read. */
export async function getCompensation(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<Compensation | null> {
  const rows = (await tx`
    SELECT ${tx.unsafe(SUMMARY_COLUMNS)}, c.base_amount::text AS base_amount
    FROM awcms_hr_compensation c
    WHERE c.tenant_id = ${tenantId} AND c.id = ${id}
  `) as (Row & { base_amount: string })[];
  const row = rows[0];

  return row ? { ...toSummary(row), baseAmount: row.base_amount } : null;
}

export type CompensationRefusal =
  | { outcome: "not_found" }
  | { outcome: "employment_not_found" }
  | { outcome: "own_compensation" }
  | { outcome: "own_proposal" }
  | { outcome: "invalid_state"; status: CompensationStatus }
  | { outcome: "employment_not_live" }
  | { outcome: "period_locked" }
  | { outcome: "reason_required" }
  | { outcome: "date_passed" }
  | { outcome: "proposal_open" };

export type CompensationResult =
  { outcome: "ok"; compensation: CompensationSummary } | CompensationRefusal;

/** Is `effectiveFrom` on or before the last day of a locked period? */
async function touchesLockedPeriod(
  tx: Bun.SQL,
  tenantId: string,
  effectiveFrom: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_hr_payroll_periods
      WHERE tenant_id = ${tenantId} AND status = 'locked'
        AND ends_on >= ${effectiveFrom}::date
    ) AS locked
  `) as { locked: boolean }[];

  return rows[0]!.locked;
}

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  event: "proposed" | "approved" | "rejected",
  version: CompensationSummary
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.compensation.${event}`,
    resourceType: "compensation",
    resourceId: version.id,
    severity: "warning",
    message: `Compensation version ${event}.`,
    // Never an amount, a reason or a name (hr-payroll.md section 11.3).
    attributes: {
      employmentId: version.employmentId,
      effectiveFrom: version.effectiveFrom
    },
    correlationId: actor.correlationId
  });
}

export async function proposeCompensation(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: CompensationProposal
): Promise<CompensationResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const employments = (await tx`
    SELECT (e.deleted_at IS NULL
            AND ${input.effectiveFrom}::date >= e.hired_on
            AND (e.terminated_on IS NULL
                 OR ${input.effectiveFrom}::date <= e.terminated_on)) AS live,
           awcms_hr_payroll_is_payee(e.tenant_id, ${actor.actorTenantUserId}::uuid, e.id) AS own,
           ${input.effectiveFrom}::date < awcms_hr_payroll_today(e.tenant_id) AS past
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId} AND e.id = ${input.employmentId}
    FOR NO KEY UPDATE
  `) as { live: boolean; own: boolean; past: boolean }[];
  const employment = employments[0];

  if (!employment) return { outcome: "employment_not_found" };
  if (employment.own) return { outcome: "own_compensation" };
  if (!employment.live) return { outcome: "employment_not_live" };
  if (employment.past && input.reasonCode === null) {
    return { outcome: "reason_required" };
  }

  await lockPayrollTenant(tx, tenantId, "shared");

  if (await touchesLockedPeriod(tx, tenantId, input.effectiveFrom)) {
    return { outcome: "period_locked" };
  }

  const rows = (await tx`
    INSERT INTO awcms_hr_compensation AS c
      (tenant_id, employment_id, effective_from, pay_basis, base_amount,
       currency_code, reason_code)
    VALUES (${tenantId}, ${input.employmentId}, ${input.effectiveFrom}::date,
            ${input.payBasis}, ${input.baseAmount}::numeric,
            ${input.currencyCode}, ${input.reasonCode})
    ON CONFLICT (tenant_id, employment_id, effective_from)
      WHERE status = 'proposed' DO NOTHING
    RETURNING ${tx.unsafe(SUMMARY_COLUMNS)}
  `) as Row[];

  if (!rows[0]) return { outcome: "proposal_open" };

  const compensation = toSummary(rows[0]);
  await audit(tx, tenantId, actor, "proposed", compensation);

  return { outcome: "ok", compensation };
}

export async function decideCompensation(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  decision: "approved" | "rejected"
): Promise<CompensationResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const found = (await tx`
    SELECT c.status, c.effective_from::text AS effective_from,
           (e.deleted_at IS NULL AND c.effective_from >= e.hired_on
            AND (e.terminated_on IS NULL OR c.effective_from <= e.terminated_on)) AS live,
           awcms_hr_payroll_is_payee(c.tenant_id, ${actor.actorTenantUserId}::uuid, c.employment_id) AS own,
           awcms_hr_payroll_same_person(c.tenant_id, ${actor.actorTenantUserId}::uuid, c.proposed_by) AS proposed_it,
           (c.reason_code IS NULL
            AND c.effective_from < awcms_hr_payroll_today(c.tenant_id)) AS passed
    FROM awcms_hr_compensation c
    JOIN awcms_hr_employments e
      ON e.tenant_id = c.tenant_id AND e.id = c.employment_id
    WHERE c.tenant_id = ${tenantId} AND c.id = ${id}
    FOR UPDATE OF c FOR NO KEY UPDATE OF e
  `) as {
    status: CompensationStatus;
    effective_from: string;
    live: boolean;
    own: boolean;
    proposed_it: boolean;
    passed: boolean;
  }[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };
  if (current.own) return { outcome: "own_compensation" };
  if (current.status !== "proposed") {
    return { outcome: "invalid_state", status: current.status };
  }

  if (decision === "approved") {
    if (current.proposed_it) return { outcome: "own_proposal" };
    if (!current.live) return { outcome: "employment_not_live" };
    if (current.passed) return { outcome: "date_passed" };

    await lockPayrollTenant(tx, tenantId, "shared");

    if (await touchesLockedPeriod(tx, tenantId, current.effective_from)) {
      return { outcome: "period_locked" };
    }
  }

  const rows = (await tx`
    UPDATE awcms_hr_compensation AS c SET status = ${decision}
    WHERE c.tenant_id = ${tenantId} AND c.id = ${id}
    RETURNING ${tx.unsafe(SUMMARY_COLUMNS)}
  `) as Row[];
  const compensation = toSummary(rows[0]!);
  await audit(tx, tenantId, actor, decision, compensation);

  return { outcome: "ok", compensation };
}
