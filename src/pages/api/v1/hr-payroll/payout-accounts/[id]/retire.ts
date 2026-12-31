import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  projectStoredPayoutAccountBody,
  toPayoutAccountReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-receipt";
import { payoutAccountRefusal } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import { retirePayoutAccount } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-store";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validateReason } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";

type RetirePrepared = {
  id: string;
  idempotencyKey: string;
  reasonCode: string;
};

/**
 * `POST /api/v1/hr-payroll/payout-accounts/{id}/retire` — retire the account in
 * force, or withdraw a proposal, for good, with a `reasonCode`. The row stays.
 * Refused with 403 for the person it pays. `Idempotency-Key` required, audited at
 * `warning`.
 */
export const POST = defineTenantRoute<RetirePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(request, validateReason);

    return input instanceof Response
      ? input
      : { id, idempotencyKey, reasonCode: input.reasonCode };
  },
  authorize: HR_PAYROLL_GUARDS.payoutAccounts.update,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payoutAccounts.update
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_payout_account_retire",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id, reasonCode: prepared.reasonCode },
      async () => {
        const result = await retirePayoutAccount(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          prepared.reasonCode
        );

        return result.outcome === "ok"
          ? { status: 200, body: toPayoutAccountReceipt(result.account) }
          : payoutAccountRefusal(result);
      },
      projectStoredPayoutAccountBody
    );
  }
});
