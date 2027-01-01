import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import { decideRetirement } from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-calculation-store";
import {
  prepareRetirementStep,
  retirementRefusal,
  type RetirementStepPrepared
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-retirement-route-support";
import { runIdempotent } from "../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { requireStepUp } from "../../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/pay-rule-sets/{id}/retirement/confirm` — confirm the proposal
 * that was read (`retirementId`). Refused with 403 for its proposer, also under another
 * login, and with 409 when it is no longer open or a finalized or paid run from its date on
 * used the set. A confirmed retirement never changes. Needs a recent step-up and an
 * `Idempotency-Key`. Audited.
 */
export const POST = defineTenantRoute<RetirementStepPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareRetirementStep,
  authorize: HR_PAYROLL_GUARDS.rules.retire,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.retire
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    const { setId, input } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_rule_set_retirement_confirm",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { setId, input },
      async () => {
        const result = await decideRetirement(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          setId,
          input.retirementId,
          "confirmed"
        );

        return result.outcome === "ok"
          ? { status: 200, body: result.retirement }
          : retirementRefusal(result);
      }
    );
  }
});
