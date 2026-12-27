import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { getCompensation } from "../../../../../modules/hr-payroll/application/hr-payroll-compensation-store";
import {
  asUuid,
  badId
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedReader } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-reader";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/compensation/{id}` — one version with its amount, a
 * decimal string. The only route that answers with an agreed pay. The read is
 * audited in the same transaction; if that fails, nothing is returned. A caller
 * confined to a business scope is refused.
 */
export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => {
    const id = asUuid(params.id);

    return id ? { id } : badId();
  },
  authorize: HR_PAYROLL_GUARDS.compensation.read,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedReader(
      tx,
      {
        tenantId,
        tenantUserId: auth.context.tenantUserId,
        tokenHash,
        now
      },
      HR_PAYROLL_GUARDS.compensation.read
    );

    if (refused) return refused;

    const compensation = await getCompensation(tx, tenantId, prepared.id);

    if (!compensation) {
      return fail(404, "RESOURCE_NOT_FOUND", "Compensation version not found.");
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.compensation.read",
      itemCount: 1,
      resourceIds: [compensation.id],
      correlationId: locals.correlationId
    });

    return ok(compensation, {}, { "cache-control": "private, no-store" });
  }
});
