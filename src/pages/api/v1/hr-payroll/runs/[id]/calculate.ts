import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { calculateReversalRun } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-lifecycle-store";
import {
  projectStoredRunBody,
  toRunReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-run-receipt";
import { runRefusal } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";

/**
 * `POST /api/v1/hr-payroll/runs/{id}/calculate` — calculate a draft reversal from the run
 * it undoes. It takes no body: every line follows from the original. Refused with 403 for
 * whoever asked for the reversal and for a person the run pays, also under another login,
 * and with 409 for a run that is not a reversal or no longer a draft. High-risk, with an
 * `Idempotency-Key` and audited without an amount. It approves and pays nothing.
 */
export const POST = defineTenantRoute<{ id: string; idempotencyKey: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    return idempotencyKey instanceof Response
      ? idempotencyKey
      : { id, idempotencyKey };
  },
  authorize: HR_PAYROLL_GUARDS.runs.calculate,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.calculate
    );

    if (refused) return refused;

    const { id } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_calculate",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id },
      async () => {
        const result = await calculateReversalRun(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          id
        );

        return result.outcome === "ok"
          ? { status: 200, body: toRunReceipt(result.run) }
          : runRefusal(result);
      },
      projectStoredRunBody
    );
  }
});
