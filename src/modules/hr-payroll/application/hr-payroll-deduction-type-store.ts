/**
 * Deduction types (Issue #957; `docs/awcms/hr-payroll.md` section 9): what a tenant
 * may take from pay, each with the legal ground the tenant relies on, in its own
 * words. The repository ships none and judges none. A version is drafted by one
 * person, published by another, and never edited; a change is a new version.
 *
 * No person and no amount.
 */
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type {
  DeductionTypeInput,
  EvidenceScope
} from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export const DEDUCTION_TYPE_PAGE_SIZE = 50;

export type DeductionTypeStatus = "draft" | "published" | "retired";

export type DeductionType = {
  id: string;
  code: string;
  /** Counts up per code. */
  version: number;
  legalGround: string;
  evidenceScope: EvidenceScope;
  evidenceRef: string | null;
  status: DeductionTypeStatus;
  createdAt: string;
  createdBy: string;
  publishedAt: string | null;
  publishedBy: string | null;
  retiredAt: string | null;
  retiredBy: string | null;
};

type Row = {
  id: string;
  code: string;
  version: number;
  legal_ground: string;
  evidence_scope: EvidenceScope;
  evidence_ref: string | null;
  status: DeductionTypeStatus;
  created_at: Date;
  created_by: string;
  published_at: Date | null;
  published_by: string | null;
  retired_at: Date | null;
  retired_by: string | null;
};

const COLUMNS = `id, code, version, legal_ground, evidence_scope, evidence_ref,
  status, created_at, created_by, published_at, published_by, retired_at,
  retired_by`;

function toDeductionType(row: Row): DeductionType {
  return {
    id: row.id,
    code: row.code,
    version: row.version,
    legalGround: row.legal_ground,
    evidenceScope: row.evidence_scope,
    evidenceRef: row.evidence_ref,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    publishedAt: row.published_at?.toISOString() ?? null,
    publishedBy: row.published_by,
    retiredAt: row.retired_at?.toISOString() ?? null,
    retiredBy: row.retired_by
  };
}

/** Newest first, withdrawn versions included, keyset paginated. */
export async function listDeductionTypes(
  tx: Bun.SQL,
  tenantId: string,
  cursor?: KeysetCursor
): Promise<{ deductionTypes: DeductionType[]; nextCursor: string | null }> {
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(COLUMNS)},
           ${tx.unsafe(utcMicrosecondTextSql("created_at"))} AS cursor_at
    FROM awcms_hr_payroll_deduction_types
    WHERE tenant_id = ${tenantId}
      AND (${cursorAt}::timestamptz IS NULL
           OR (created_at, id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT ${DEDUCTION_TYPE_PAGE_SIZE}
  `) as (Row & { cursor_at: string })[];
  const last = rows[rows.length - 1];

  return {
    deductionTypes: rows.map(toDeductionType),
    nextCursor:
      rows.length === DEDUCTION_TYPE_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  event: "drafted" | "published" | "retired",
  type: DeductionType
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.deduction_type.${event}`,
    resourceType: "payroll_deduction_type",
    resourceId: type.id,
    severity: event === "drafted" ? "info" : "warning",
    message: `Payroll deduction type ${event}.`,
    attributes: { code: type.code, version: type.version },
    correlationId: actor.correlationId
  });
}

export async function createDeductionType(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: DeductionTypeInput
): Promise<DeductionType> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const rows = (await tx`
    INSERT INTO awcms_hr_payroll_deduction_types
      (tenant_id, code, legal_ground, evidence_scope, evidence_ref)
    VALUES (${tenantId}, ${input.code}, ${input.legalGround},
            ${input.evidenceScope}, ${input.evidenceRef})
    RETURNING ${tx.unsafe(COLUMNS)}
  `) as Row[];
  const type = toDeductionType(rows[0]!);
  await audit(tx, tenantId, actor, "drafted", type);

  return type;
}

export type DecideDeductionTypeResult =
  | { outcome: "ok"; deductionType: DeductionType }
  | { outcome: "not_found" }
  | { outcome: "own_draft" }
  | { outcome: "already_published" }
  | { outcome: "invalid_state"; status: DeductionTypeStatus };

/** Puts a draft into force, or withdraws a draft or a published version for good. */
export async function decideDeductionType(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  decision: "published" | "retired"
): Promise<DecideDeductionTypeResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const found = (await tx`
    SELECT t.status,
           awcms_hr_payroll_same_person(t.tenant_id, ${actor.actorTenantUserId}::uuid, t.created_by) AS own,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_deduction_types o
             WHERE o.tenant_id = t.tenant_id AND o.code = t.code
               AND o.status = 'published'
           ) AS in_force
    FROM awcms_hr_payroll_deduction_types t
    WHERE t.tenant_id = ${tenantId} AND t.id = ${id}
    FOR UPDATE OF t
  `) as { status: DeductionTypeStatus; own: boolean; in_force: boolean }[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };

  if (
    current.status === "retired" ||
    (decision === "published" && current.status !== "draft")
  ) {
    return { outcome: "invalid_state", status: current.status };
  }

  if (decision === "published") {
    if (current.own) return { outcome: "own_draft" };
    if (current.in_force) return { outcome: "already_published" };
  }

  const rows = (await tx`
    UPDATE awcms_hr_payroll_deduction_types SET status = ${decision}
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(COLUMNS)}
  `) as Row[];
  const type = toDeductionType(rows[0]!);
  await audit(tx, tenantId, actor, decision, type);

  return { outcome: "ok", deductionType: type };
}
