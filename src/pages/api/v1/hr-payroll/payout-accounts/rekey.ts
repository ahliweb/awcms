import { ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { rekeyPayoutAccounts } from "../../../../../modules/hr-payroll/application/hr-payroll-payout-rekey";
import { requirePayoutRings } from "../../../../../modules/hr-payroll/application/hr-payroll-payout-route-support";
import { readValidatedBody } from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validateRekey } from "../../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `POST /api/v1/hr-payroll/payout-accounts/rekey` — move the next batch of this
 * tenant's accounts to the first key of both rings, retired ones included. Repeat
 * with `after` until `next` is `null`; an old key may be removed only when
 * `remaining` is 0 in every tenant and no retained backup needs it. It answers
 * counts, never an account. No `Idempotency-Key`: a second call finds the rows
 * already moved. Audited.
 */
export const POST = defineTenantRoute<{ after: string | null }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request }) => readValidatedBody(request, validateRekey),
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

    return ok(
      await rekeyPayoutAccounts(
        tx,
        tenantId,
        {
          actorTenantUserId: auth.context.tenantUserId,
          correlationId: locals.correlationId
        },
        rings,
        prepared.after
      )
    );
  }
});
