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
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/compensation/{id}/approve` — approve a proposed
 * version; it is then the pay in force from its date. High-risk. Refused with 403
 * for the person who proposed it and for the person it pays, also when they use
 * another login, and with 409 when it was already decided, the date is outside
 * the employment, on or before the last day of a locked period, or passed while a
 * proposal without a reason code waited.
 * Needs a recent step-up (ADR-0141 section 6). `Idempotency-Key` required, audited
 * without the amount.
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

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_compensation_approve",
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
          "approved"
        );

        return result.outcome === "ok"
          ? { status: 200, body: toCompensationReceipt(result.compensation) }
          : compensationRefusal(result);
      },
      projectStoredCompensationBody
    );
  }
});
