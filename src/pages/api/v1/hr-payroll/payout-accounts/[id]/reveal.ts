import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  lockRevealAgainstApprovals,
  PAYOUT_REVEALED,
  PAYOUT_REVEAL_FAILED,
  refuseRevealOverLimit
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-reveal-limit";
import {
  payoutAccountRefusal,
  requirePayoutRings,
  requirePayoutStepUp
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import { getSealedPayoutAccount } from "../../../../../../modules/hr-payroll/application/hr-payroll-payout-store";
import {
  asUuid,
  badId,
  readValidatedBody
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { readAccountNumber } from "../../../../../../modules/hr-payroll/domain/hr-payroll-payout-account";
import {
  HR_PAYROLL_GUARDS,
  HR_PAYROLL_MODULE_KEY
} from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validateReason } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";

const NO_STORE = { "cache-control": "no-store" };

/**
 * `POST /api/v1/hr-payroll/payout-accounts/{id}/reveal` — ONE account number in
 * clear, with a `reasonCode` (ADR-0137 section 4). High-risk.
 *
 * In this order: the permission with an enrolled factor, the caller is not confined
 * to a scope, the step-up, the keys, the limit, and only then the row. So a caller
 * who is refused learns nothing about an id, and nothing is decrypted for them.
 *
 * One `warning` audit row per number names who and which account, never the number,
 * its hash or its mask. It is in the same transaction: if it cannot be written,
 * nothing is answered. A stored value that cannot be opened is a uniform 500, and
 * an audit row with the reason.
 *
 * Whoever reveals a number may not approve it, so a reveal and an approval of one
 * tenant do not run at once.
 *
 * No `Idempotency-Key`: a stored answer would be a second copy of the number.
 */
export const POST = defineTenantRoute<{ id: string; reasonCode: string }>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const input = await readValidatedBody(request, validateReason);

    return input instanceof Response ? input : { id, ...input };
  },
  authorize: HR_PAYROLL_GUARDS.payoutAccounts.reveal,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payoutAccounts.reveal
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
    const retryAfter = await refuseRevealOverLimit(tx, tenantId, actor);

    if (retryAfter !== null) {
      return fail(
        429,
        "RATE_LIMITED",
        "Too many payout accounts were revealed; retry later.",
        {},
        undefined,
        { ...NO_STORE, "retry-after": String(retryAfter) }
      );
    }

    await lockRevealAgainstApprovals(tx, tenantId);

    const account = await getSealedPayoutAccount(tx, tenantId, prepared.id);

    if (!account) return payoutAccountRefusal({ outcome: "not_found" });

    const read = readAccountNumber(account, tenantId, rings);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor.actorTenantUserId,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action: read.ok ? PAYOUT_REVEALED : PAYOUT_REVEAL_FAILED,
      resourceType: "payout_account",
      resourceId: account.id,
      severity: "warning",
      message: read.ok
        ? "A payout account number was revealed."
        : "A stored payout account number could not be opened.",
      attributes: {
        employmentId: account.employment_id,
        reasonCode: prepared.reasonCode,
        stepUp,
        ...(read.ok ? {} : { failure: read.failure })
      },
      correlationId: actor.correlationId
    });

    // Returned, not thrown: a thrown error would take the audit row with it.
    if (!read.ok) {
      return fail(
        500,
        "DECRYPTION_FAILED",
        "The account number could not be read.",
        {},
        undefined,
        NO_STORE
      );
    }

    return ok(
      {
        id: account.id,
        payoutScheme: account.payout_scheme,
        bankCode: account.bank_code,
        accountNumber: read.accountNumber
      },
      {},
      { ...NO_STORE, pragma: "no-cache" }
    );
  }
});
