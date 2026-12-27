import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  projectStoredCompensationBody,
  toCompensationReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-compensation-receipt";
import { decideCompensation } from "../../../../../../modules/hr-payroll/application/hr-payroll-compensation-store";
import {
  compensationRefusal,
  prepareDecision,
  runIdempotent,
  type DecisionPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";

/**
 * `POST /api/v1/hr-payroll/compensation/{id}/reject` — reject a proposed version.
 * It needs the approve permission. The proposer may withdraw their own proposal
 * this way; the person it pays may not decide it. A rejection stays possible after
 * the employment ended or the period was locked. `Idempotency-Key` required.
 */
export const POST = defineTenantRoute<DecisionPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareDecision,
  authorize: HR_PAYROLL_GUARDS.compensation.approve,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.compensation.approve
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_compensation_reject",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id },
      async () => {
        const result = await decideCompensation(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          "rejected"
        );

        return result.outcome === "ok"
          ? { status: 200, body: toCompensationReceipt(result.compensation) }
          : compensationRefusal(result);
      },
      projectStoredCompensationBody
    );
  }
});
