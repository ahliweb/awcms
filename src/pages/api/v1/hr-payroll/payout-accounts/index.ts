import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  projectStoredAcknowledgementBody,
  toPayoutAccountAcknowledgement
} from "../../../../../modules/hr-payroll/application/hr-payroll-payout-receipt";
import {
  payoutAccountRefusal,
  requirePayoutRings
} from "../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import {
  addPayoutAccount,
  listPayoutAccounts,
  PAYOUT_ACCOUNT_STATUSES,
  type PayoutAccountStatus
} from "../../../../../modules/hr-payroll/application/hr-payroll-payout-store";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { accountHashCandidates } from "../../../../../modules/hr-payroll/domain/hr-payroll-payout-account";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayoutAccount,
  type PayoutAccountInput
} from "../../../../../modules/hr-payroll/domain/hr-payroll-validation";

type ListPrepared = {
  employmentId?: string;
  status?: PayoutAccountStatus;
  cursor: ReturnType<typeof decodeKeysetCursor>;
};

/**
 * `GET /api/v1/hr-payroll/payout-accounts` — payout accounts, newest first, keyset
 * paginated (`?cursor=`), optionally for one `employmentId` or `status`. The number
 * is masked, always. It needs no key, so it also works while the keys are missing.
 */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const employmentId = url.searchParams.get("employmentId");
    const status = url.searchParams.get("status");
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText ? decodeKeysetCursor(cursorText) : null;

    if (employmentId && !asUuid(employmentId)) {
      return badId("employmentId");
    }

    if (
      status &&
      !(PAYOUT_ACCOUNT_STATUSES as readonly string[]).includes(status)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `status must be one of ${PAYOUT_ACCOUNT_STATUSES.join(", ")}.`
      );
    }

    if (cursorText && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is not valid.");
    }

    return {
      employmentId: asUuid(employmentId) ?? undefined,
      status: (status as PayoutAccountStatus | null) || undefined,
      cursor
    };
  },
  authorize: HR_PAYROLL_GUARDS.payoutAccounts.read,
  handler: async ({ tx, tenantId, auth, prepared, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payoutAccounts.read
    );

    if (refused) return refused;

    return ok(
      await listPayoutAccounts(
        tx,
        tenantId,
        { employmentId: prepared.employmentId, status: prepared.status },
        prepared.cursor ?? undefined
      ),
      {},
      { "cache-control": "private, no-store" }
    );
  }
});

type CreatePrepared = { idempotencyKey: string; input: PayoutAccountInput };

/**
 * `POST /api/v1/hr-payroll/payout-accounts` — add an account as a proposal. Nobody
 * is paid there until somebody else approves it. Refused for your own employment
 * (403) and while the keys are missing (503, nothing stored). The answer is `202`
 * and always the same, also when the account is already known. An open proposal of
 * the employment for another account is retired. `Idempotency-Key` required, audited
 * at `warning` without the number.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePayoutAccount);

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.payoutAccounts.update,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payoutAccounts.update
    );

    if (refused) return refused;

    const rings = requirePayoutRings();

    if (rings instanceof Response) return rings;

    const { accountNumber, ...rest } = prepared.input;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_payout_account_add",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      // What is stored of the request is an unkeyed hash, and an account number is
      // short enough to guess behind one. So it goes in as its keyed hash.
      {
        ...rest,
        account: accountHashCandidates(
          accountNumber,
          { tenantId, scheme: rest.payoutScheme },
          rings
        )[0]
      },
      async () => {
        const result = await addPayoutAccount(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input,
          rings
        );

        return result.outcome === "ok"
          ? { status: 202, body: toPayoutAccountAcknowledgement() }
          : payoutAccountRefusal(result);
      },
      projectStoredAcknowledgementBody
    );
  }
});
