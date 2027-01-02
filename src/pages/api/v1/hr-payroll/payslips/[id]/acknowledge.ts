import { ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { payslipNotFound } from "../../../../../../modules/hr-payroll/application/hr-payroll-payslip-route-support";
import { acknowledgeOwnPayslip } from "../../../../../../modules/hr-payroll/application/hr-payroll-payslip-store";
import {
  asUuid,
  badId,
  readValidatedBody
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validateEmptyBody } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `POST /api/v1/hr-payroll/payslips/{id}/acknowledge` — the employee confirms they have
 * seen their released payslip. Idempotent by itself: repeating it answers with the
 * first time and writes nothing, so no `Idempotency-Key` is needed. Anything that is
 * not the caller's released payslip is 404. A write cannot come from an ownership
 * grant, so the employee needs `payslip_acknowledgements.create`.
 */
export const POST = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ params, request }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const body = await readValidatedBody(request, validateEmptyBody);

    return body instanceof Response ? body : { id };
  },
  authorize: HR_PAYROLL_GUARDS.payslipAcknowledgements.create,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const acknowledged = await acknowledgeOwnPayslip(
      tx,
      tenantId,
      {
        actorTenantUserId: auth.context.tenantUserId,
        correlationId: locals.correlationId
      },
      prepared.id
    );

    return acknowledged
      ? ok(acknowledged, {}, { "cache-control": "private, no-store" })
      : payslipNotFound();
  }
});
