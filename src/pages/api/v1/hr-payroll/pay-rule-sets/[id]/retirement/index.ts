import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import { proposeRetirement } from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-calculation-store";
import { retirementRefusal } from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-retirement-route-support";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayRuleRetirement,
  type PayRuleRetirementInput
} from "../../../../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";
import { requireStepUp } from "../../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/pay-rule-sets/{id}/retirement` — propose the date from which a
 * set no longer applies. It retires nothing until another person confirms it. Refused
 * with 409 while the set has an open or confirmed retirement. Needs a recent step-up and
 * an `Idempotency-Key`. Audited.
 */
export const POST = defineTenantRoute<{
  setId: string;
  idempotencyKey: string;
  input: PayRuleRetirementInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const setId = asUuid(params.id);

    if (!setId) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePayRuleRetirement);

    return input instanceof Response ? input : { setId, idempotencyKey, input };
  },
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
      "hr_payroll_pay_rule_set_retirement_propose",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { setId, input },
      async () => {
        const result = await proposeRetirement(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          setId,
          input
        );

        return result.outcome === "ok"
          ? { status: 201, body: result.retirement }
          : retirementRefusal(result);
      }
    );
  }
});
