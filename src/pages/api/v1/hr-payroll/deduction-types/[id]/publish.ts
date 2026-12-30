import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { decideDeductionType } from "../../../../../../modules/hr-payroll/application/hr-payroll-deduction-type-store";
import {
  deductionTypeAnswer,
  prepareDecision,
  runIdempotent,
  type DecisionPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/deduction-types/{id}/publish` — put a draft into force; a
 * run line may use it from then on. Refused with 403 for the person who drafted it,
 * also when they use another login, and with 409 when it is not a draft or another
 * version of the code is in force. Needs a recent step-up (ADR-0141 section 6).
 * `Idempotency-Key` required. Audited.
 */
export const POST = defineTenantRoute<DecisionPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareDecision,
  authorize: HR_PAYROLL_GUARDS.deductionTypes.publish,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.deductionTypes.publish
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_deduction_type_publish",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id },
      async () =>
        deductionTypeAnswer(
          await decideDeductionType(
            tx,
            tenantId,
            {
              actorTenantUserId: auth.context.tenantUserId,
              correlationId: locals.correlationId
            },
            prepared.id,
            "published"
          )
        )
    );
  }
});
