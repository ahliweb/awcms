import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { getRunCalculation } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-calculation-store";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/runs/{id}/calculation` — what the newest calculation of a run
 * was told (settings, period, rule versions) and its open findings, which name employments.
 * It carries no amount, but says why a person is not paid, so it needs the permission of
 * the lines. Audited in the same transaction; if that fails, nothing is returned. A caller
 * confined to a business scope is refused.
 */
export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => {
    const id = asUuid(params.id);

    return id ? { id } : badId();
  },
  authorize: HR_PAYROLL_GUARDS.runLines.read,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runLines.read
    );

    if (refused) return refused;

    const found = await getRunCalculation(tx, tenantId, prepared.id);

    if (!found) {
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    }

    const findings = found.calculation?.findings ?? [];

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.run_lines.read",
      itemCount: findings.length,
      resourceIds: findings.map((finding) => finding.id),
      correlationId: locals.correlationId
    });

    return ok(found, {}, { "cache-control": "private, no-store" });
  }
});
