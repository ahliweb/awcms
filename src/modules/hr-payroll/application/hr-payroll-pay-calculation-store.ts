/**
 * What a tenant states for the calculation of a run, and the dated retirement of a pay
 * rule set (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; `sql/1510`). Terms for
 * everybody: no person who is paid and no amount of pay. Nothing here calculates.
 *
 * A retirement is refused when a finalized or paid run, not reversed, of a period from
 * its date on has a line that used the set. That is asked under the payroll lock of the
 * tenant, which a finalization holds shared. It is not asked by a trigger.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import type {
  PayCalculationSettingsInput,
  PayRuleRetirementInput
} from "../domain/hr-payroll-pay-rule-validation";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";
import {
  toRetirement,
  type PayRuleSetRetirement,
  type RetirementRow
} from "./hr-payroll-pay-rule-store";

export type PayCalculationSettings = {
  /** All `null` while the tenant never stated them. There is no default. */
  basePayCountsInGross: boolean | null;
  basePayCountsInTaxable: boolean | null;
  prorationRoundingUnit: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
};

export async function getPayCalculationSettings(
  tx: Bun.SQL,
  tenantId: string
): Promise<PayCalculationSettings> {
  const rows = (await tx`
    SELECT base_pay_counts_in_gross, base_pay_counts_in_taxable,
           trim_scale(proration_rounding_unit)::text AS unit, updated_at, updated_by
    FROM awcms_hr_pay_calculation_settings
    WHERE tenant_id = ${tenantId}
  `) as {
    base_pay_counts_in_gross: boolean;
    base_pay_counts_in_taxable: boolean;
    unit: string;
    updated_at: Date;
    updated_by: string;
  }[];
  const row = rows[0];

  return {
    basePayCountsInGross: row?.base_pay_counts_in_gross ?? null,
    basePayCountsInTaxable: row?.base_pay_counts_in_taxable ?? null,
    prorationRoundingUnit: row?.unit ?? null,
    updatedAt: row?.updated_at.toISOString() ?? null,
    updatedBy: row?.updated_by ?? null
  };
}

/** The same values again write and audit nothing. */
export async function setPayCalculationSettings(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: PayCalculationSettingsInput
): Promise<{ changed: boolean; settings: PayCalculationSettings }> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const before = await getPayCalculationSettings(tx, tenantId);
  const rows = (await tx`
    INSERT INTO awcms_hr_pay_calculation_settings AS s
      (tenant_id, base_pay_counts_in_gross, base_pay_counts_in_taxable,
       proration_rounding_unit)
    VALUES (${tenantId}, ${input.basePayCountsInGross},
            ${input.basePayCountsInTaxable}, ${input.prorationRoundingUnit}::numeric)
    ON CONFLICT (tenant_id) DO UPDATE
      SET base_pay_counts_in_gross = EXCLUDED.base_pay_counts_in_gross,
          base_pay_counts_in_taxable = EXCLUDED.base_pay_counts_in_taxable,
          proration_rounding_unit = EXCLUDED.proration_rounding_unit
      WHERE (s.base_pay_counts_in_gross, s.base_pay_counts_in_taxable,
             s.proration_rounding_unit)
        IS DISTINCT FROM
            (EXCLUDED.base_pay_counts_in_gross,
             EXCLUDED.base_pay_counts_in_taxable,
             EXCLUDED.proration_rounding_unit)
    RETURNING 1
  `) as unknown[];
  const settings = await getPayCalculationSettings(tx, tenantId);

  if (rows.length === 0) return { changed: false, settings };

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.calculation_settings.configured",
    resourceType: "payroll_calculation_settings",
    resourceId: tenantId,
    severity: "warning",
    message: "The payroll calculation settings were changed.",
    attributes: {
      basePayCountsInGrossBefore: before.basePayCountsInGross,
      basePayCountsInGrossAfter: settings.basePayCountsInGross,
      basePayCountsInTaxableBefore: before.basePayCountsInTaxable,
      basePayCountsInTaxableAfter: settings.basePayCountsInTaxable,
      prorationRoundingUnitBefore: before.prorationRoundingUnit,
      prorationRoundingUnitAfter: settings.prorationRoundingUnit
    },
    correlationId: actor.correlationId
  });

  return { changed: true, settings };
}

// Retirement ------------------------------------------------------------------

export type RetirementRefusal =
  | { outcome: "not_found" }
  /** The set already has an open or confirmed retirement. */
  | { outcome: "already_retiring" }
  | { outcome: "limit_reached" }
  | { outcome: "invalid_state"; status: PayRuleSetRetirement["status"] }
  | { outcome: "own_proposal" }
  | { outcome: "used_by_finalized_run" };

export type RetirementResult =
  { outcome: "ok"; retirement: PayRuleSetRetirement } | RetirementRefusal;

const RETIREMENT_COLUMNS = `id, retired_from::text AS retired_from, reason_code,
  status, requested_at, requested_by, confirmed_at, confirmed_by`;

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  step: "proposed" | "confirmed" | "withdrawn",
  code: string,
  setId: string,
  retirement: PayRuleSetRetirement
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.pay_rule_set.retirement_${step}`,
    resourceType: "payroll_pay_rule_set",
    resourceId: setId,
    severity: step === "confirmed" ? "warning" : "info",
    message: `Payroll pay rule set retirement ${step}.`,
    attributes: {
      code,
      retirementId: retirement.id,
      retiredFrom: retirement.retiredFrom,
      reasonCode: retirement.reasonCode
    },
    correlationId: actor.correlationId
  });
}

export async function proposeRetirement(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  input: PayRuleRetirementInput
): Promise<RetirementResult> {
  const sets = (await tx`
    SELECT code FROM awcms_hr_pay_rule_sets
    WHERE tenant_id = ${tenantId} AND id = ${setId}
  `) as { code: string }[];

  if (!sets[0]) return { outcome: "not_found" };

  await setPayrollActor(tx, actor.actorTenantUserId);

  let rows: RetirementRow[];

  try {
    // A savepoint: a refusal must not abort the transaction of the request.
    rows = (await tx.savepoint(
      (sp) => sp`
        INSERT INTO awcms_hr_pay_rule_set_retirements
          (tenant_id, rule_set_id, retired_from, reason_code)
        VALUES (${tenantId}, ${setId}, ${input.retiredFrom}::date,
                ${input.reasonCode})
        RETURNING ${sp.unsafe(RETIREMENT_COLUMNS)}
      `
    )) as RetirementRow[];
  } catch (error) {
    const state =
      error instanceof Bun.SQL.PostgresError ? String(error.errno) : null;

    if (state === "23505") return { outcome: "already_retiring" };
    if (state === "54000") return { outcome: "limit_reached" };

    throw error;
  }

  const retirement = toRetirement(rows[0]!);
  await audit(tx, tenantId, actor, "proposed", sets[0].code, setId, retirement);

  return { outcome: "ok", retirement };
}

/** Confirms or withdraws the open proposal that the caller read. */
export async function decideRetirement(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  retirementId: string,
  step: "confirmed" | "withdrawn"
): Promise<RetirementResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  if (step === "confirmed") {
    await lockPayrollTenant(tx, tenantId, "exclusive");
  }

  const found = (await tx`
    SELECT r.status, r.retired_from::text AS retired_from, s.code,
           s.selection_basis,
           awcms_hr_pay_rule_same_person(
             r.tenant_id, ${actor.actorTenantUserId}::uuid, r.requested_by) AS own
    FROM awcms_hr_pay_rule_set_retirements r
    JOIN awcms_hr_pay_rule_sets s
      ON s.tenant_id = r.tenant_id AND s.id = r.rule_set_id
    WHERE r.tenant_id = ${tenantId} AND r.rule_set_id = ${setId}
      AND r.id = ${retirementId}
    FOR UPDATE OF r
  `) as {
    status: PayRuleSetRetirement["status"];
    retired_from: string;
    code: string;
    selection_basis: string;
    own: boolean;
  }[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };
  if (current.status !== "proposed") {
    return { outcome: "invalid_state", status: current.status };
  }

  if (step === "confirmed") {
    if (current.own) return { outcome: "own_proposal" };

    const used = (await tx`
      SELECT 1
      FROM awcms_hr_payroll_rule_affected_runs(
             ${tenantId}::uuid, ${current.selection_basis},
             ${current.retired_from}::date) a
      JOIN awcms_hr_payroll_run_lines l
        ON l.tenant_id = ${tenantId} AND l.run_id = a.run_id
       AND l.removed_at IS NULL
      JOIN awcms_hr_pay_rule_versions v
        ON v.tenant_id = l.tenant_id AND v.id = l.rule_version_id
      WHERE v.rule_set_id = ${setId}
      LIMIT 1
    `) as unknown[];

    if (used.length > 0) return { outcome: "used_by_finalized_run" };
  }

  const rows = (await tx`
    UPDATE awcms_hr_pay_rule_set_retirements
    SET status = ${step}
    WHERE tenant_id = ${tenantId} AND id = ${retirementId}
    RETURNING ${tx.unsafe(RETIREMENT_COLUMNS)}
  `) as RetirementRow[];
  const retirement = toRetirement(rows[0]!);
  await audit(tx, tenantId, actor, step, current.code, setId, retirement);

  return { outcome: "ok", retirement };
}
