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
 * `POST /api/v1/hr-payroll/deduction-types/{id}/retire` — withdraw a draft or a
 * published version, for good. No new line can use it, and a run with such a line
 * cannot be approved any more; an approved run is not touched. It needs the
 * permission that publishes and a recent step-up. `Idempotency-Key` required. Audited.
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
      "hr_payroll_deduction_type_retire",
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
            "retired"
          )
        )
    );
  }
});
