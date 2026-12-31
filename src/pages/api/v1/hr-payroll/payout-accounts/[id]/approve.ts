import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  projectStoredPayoutAccountBody,
  toPayoutAccountReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-receipt";
import { refuseApprovalOverLimit } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-reveal-limit";
import {
  payoutAccountRefusal,
  requirePayoutRings,
  requirePayoutStepUp
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import { approvePayoutAccount } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-store";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { payoutApprovalFingerprint } from "../../../../../../modules/hr-payroll/domain/hr-payroll-payout-account";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayoutApproval,
  type PayoutApprovalInput
} from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";

type Prepared = {
  id: string;
  idempotencyKey: string;
  confirmation: PayoutApprovalInput;
};

/**
 * `POST /api/v1/hr-payroll/payout-accounts/{id}/approve` — put a proposed account
 * in force; the account it replaces is retired in the same transaction. High-risk
 * (finding PS-12). Refused with 403 for the person who added it and for the person
 * it pays, also when they use another login, and with 409 when it is no longer a
 * proposal. Needs a recent step-up.
 *
 * Also 403 for whoever has revealed the number, under any login of theirs, and
 * when the proposer or the approver is paid to the number through an account of
 * another employee (`hr-payroll-payout-store.ts` says which check comes when).
 *
 * The approver sends the account number again from the source document. A number
 * that does not match is 409, audited, and counted against the login: over
 * `PAYOUT_APPROVAL_MISMATCH_LIMIT` the answer is 429 and nothing is compared. An
 * account another employee has needs `acknowledgeSharedAccount`.
 *
 * `Idempotency-Key` required, audited at `warning` without the number.
 */
export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const confirmation = await readValidatedBody(
      request,
      validatePayoutApproval
    );

    return confirmation instanceof Response
      ? confirmation
      : { id, idempotencyKey, confirmation };
  },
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

    const rings = requirePayoutRings();

    if (rings instanceof Response) return rings;

    const actor = {
      actorTenantUserId: auth.context.tenantUserId,
      correlationId: locals.correlationId
    };

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_payout_account_approve",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      {
        id: prepared.id,
        account: payoutApprovalFingerprint(
          prepared.confirmation.accountNumber,
          tenantId,
          rings
        ),
        acknowledgeSharedAccount: prepared.confirmation.acknowledgeSharedAccount
      },
      async () => {
        const retryAfter = await refuseApprovalOverLimit(tx, tenantId, actor);

        if (retryAfter !== null) {
          return fail(
            429,
            "RATE_LIMITED",
            "Too many wrong account numbers were typed; retry later.",
            {},
            undefined,
            { "cache-control": "no-store", "retry-after": String(retryAfter) }
          );
        }

        const result = await approvePayoutAccount(
          tx,
          tenantId,
          actor,
          prepared.id,
          stepUp,
          prepared.confirmation,
          rings
        );

        return result.outcome === "ok"
          ? { status: 200, body: toPayoutAccountReceipt(result.account) }
          : payoutAccountRefusal(result);
      },
      projectStoredPayoutAccountBody
    );
  }
});
