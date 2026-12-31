import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  projectStoredPayoutAccountBody,
  toPayoutAccountReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-receipt";
import {
  payoutAccountRefusal,
  requirePayoutStepUp
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import { approvePayoutAccount } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-store";
import {
  prepareDecision,
  runIdempotent,
  type DecisionPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";

/**
 * `POST /api/v1/hr-payroll/payout-accounts/{id}/approve` — put a proposed account
 * in force; the account it replaces is retired in the same transaction. High-risk
 * (finding PS-12). Refused with 403 for the person who added it and for the person
 * it pays, also when they use another login, and with 409 when it is no longer a
 * proposal. Needs a recent step-up. `Idempotency-Key` required, audited at `warning`
 * without the number.
 */
export const POST = defineTenantRoute<DecisionPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareDecision,
  authorize: HR_PAYROLL_GUARDS.payoutAccounts.approve,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payoutAccounts.approve
    );

    if (refused) return refused;

    const stepUp = await requirePayoutStepUp({
      tx,
      tenantId,
      identityId: auth.context.identityId,
      tokenHash,
      now
    });

    if (stepUp instanceof Response) return stepUp;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_payout_account_approve",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id },
      async () => {
        const result = await approvePayoutAccount(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          stepUp
        );

        return result.outcome === "ok"
          ? { status: 200, body: toPayoutAccountReceipt(result.account) }
          : payoutAccountRefusal(result);
      },
      projectStoredPayoutAccountBody
    );
  }
});
