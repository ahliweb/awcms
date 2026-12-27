/**
 * The segregation-of-duties mode of a tenant (Issue #957, ADR-0136;
 * `docs/awcms/hr-payroll.md` section 7.5).
 *
 * The mode is read through `awcms_hr_payroll_sod_mode()` only, the function the
 * triggers use. "No row means strict" is therefore one statement in one place,
 * not a default repeated in every reader.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type {
  PayrollSodMode,
  SodPolicyInput
} from "../domain/hr-payroll-validation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";

export type SodPolicy = {
  mode: PayrollSodMode;
  /** Null while the tenant has never set a mode. */
  reasonCode: string | null;
  updatedAt: string | null;
};

export async function getSodPolicy(
  tx: Bun.SQL,
  tenantId: string
): Promise<SodPolicy> {
  const rows = (await tx`
    SELECT awcms_hr_payroll_sod_mode(${tenantId}::uuid) AS mode,
           s.reason_code, s.updated_at
    FROM (SELECT 1) AS one
    LEFT JOIN awcms_hr_payroll_settings s ON s.tenant_id = ${tenantId}
  `) as {
    mode: PayrollSodMode;
    reason_code: string | null;
    updated_at: Date | null;
  }[];
  const row = rows[0]!;

  return {
    mode: row.mode,
    reasonCode: row.reason_code,
    updatedAt: row.updated_at?.toISOString() ?? null
  };
}

export type SetSodPolicyResult =
  | { outcome: "ok"; changed: boolean; policy: SodPolicy }
  | { outcome: "step_up_required" };

/**
 * Sets the mode. The same mode again writes and audits nothing. Relaxing needs
 * `hasSteppedUp` (ADR-0141 section 4; the permission already requires an enrolled
 * factor); tightening never waits for it.
 */
export async function setSodPolicy(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: SodPolicyInput,
  hasSteppedUp: () => Promise<boolean>
): Promise<SetSodPolicyResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  await lockPayrollTenant(tx, tenantId, "exclusive");

  const before = await getSodPolicy(tx, tenantId);

  if (before.mode === input.mode) {
    return { outcome: "ok", changed: false, policy: before };
  }

  if (input.mode === "relaxed" && !(await hasSteppedUp())) {
    return { outcome: "step_up_required" };
  }

  await tx`
    INSERT INTO awcms_hr_payroll_settings
      (tenant_id, payroll_sod_mode, reason_code)
    VALUES (${tenantId}, ${input.mode}, ${input.reasonCode})
    ON CONFLICT (tenant_id) DO UPDATE
      SET payroll_sod_mode = EXCLUDED.payroll_sod_mode,
          reason_code = EXCLUDED.reason_code
  `;

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.sod_policy.configured",
    resourceType: "payroll_sod_policy",
    resourceId: tenantId,
    severity: "critical",
    message: "The payroll segregation-of-duties mode was changed.",
    attributes: {
      modeBefore: before.mode,
      modeAfter: input.mode,
      reasonCode: input.reasonCode
    },
    correlationId: actor.correlationId
  });

  return {
    outcome: "ok",
    changed: true,
    policy: await getSodPolicy(tx, tenantId)
  };
}
