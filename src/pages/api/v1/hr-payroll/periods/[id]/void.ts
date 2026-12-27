import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { voidPeriod } from "../../../../../../modules/hr-payroll/application/hr-payroll-period-store";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validatePeriodVoid } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `POST /api/v1/hr-payroll/periods/{id}/void` — take a mistyped period out of the
 * calendar. Its month and its days are free again, and the row stays in the list.
 * Only an open period that no run refers to (409 otherwise), and for good. It needs the permission that
 * adds periods, a `reasonCode` and an `Idempotency-Key`. Audited.
 */
export const POST = defineTenantRoute<{
  id: string;
  idempotencyKey: string;
  reasonCode: string;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) {
      return badId();
    }

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePeriodVoid);

    return input instanceof Response
      ? input
      : { id, idempotencyKey, reasonCode: input.reasonCode };
  },
  authorize: HR_PAYROLL_GUARDS.periods.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.periods.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_period_void",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id, reasonCode: prepared.reasonCode },
      async () => {
        const result = await voidPeriod(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          prepared.reasonCode
        );

        switch (result.outcome) {
          case "ok":
            return { status: 200, body: result.period };
          case "not_found":
            return fail(404, "RESOURCE_NOT_FOUND", "Payroll period not found.");
          case "invalid_state":
            return fail(
              409,
              "PERIOD_INVALID_STATE",
              `This period is already ${result.status}.`
            );
          case "has_runs":
            return fail(
              409,
              "PERIOD_HAS_RUNS",
              "A payroll run refers to this period, so it cannot be voided."
            );
        }
      }
    );
  }
});
