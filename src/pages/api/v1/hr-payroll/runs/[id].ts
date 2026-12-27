import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { getRun } from "../../../../../modules/hr-payroll/application/hr-payroll-run-store";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/runs/{id}` — one run with its totals, no person. Audited
 * and refused for a caller confined to a business scope, like the list.
 */
export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => {
    const id = asUuid(params.id);

    return id ? { id } : badId();
  },
  authorize: HR_PAYROLL_GUARDS.runs.read,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.read
    );

    if (refused) return refused;

    const { tenantUserId } = auth.context;
    const run = await getRun(tx, tenantId, prepared.id);

    if (!run) {
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: tenantUserId,
      permission: "hr_payroll.runs.read",
      itemCount: 1,
      resourceIds: [run.id],
      correlationId: locals.correlationId
    });

    return ok(run, {}, { "cache-control": "private, no-store" });
  }
});
