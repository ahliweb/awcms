import { processingRestrictionPortAdapter } from "../../../../../../modules/data-lifecycle/application/processing-restriction-port-adapter";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  prepareDecision,
  runIdempotent,
  type DecisionPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { calculateRegularRun } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-calculation-store";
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
 * it undoes, or a draft or calculated regular run from the approved pay and the published
 * rules (again if need be). It takes no body (400 for any field): nothing of a line comes
 * from the caller. Refused with 403 for a person the run pays, also under another login,
 * and on a reversal for whoever asked for it; 409 for an off-cycle run or a run in another
 * state. A calculation that could not settle something answers 200 with the warning
 * `CALCULATION_FINDINGS`; such a run is not approved. High-risk, with an `Idempotency-Key`
 * and audited without an amount. It approves and pays nothing.
 */
export const POST = defineTenantRoute<DecisionPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareDecision,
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
        const actor = {
          actorTenantUserId: auth.context.tenantUserId,
          correlationId: locals.correlationId
        };
        const reversal = await calculateReversalRun(tx, tenantId, actor, id);

        if (
          reversal.outcome !== "refused" ||
          reversal.reason !== "calculation_not_available"
        ) {
          return reversal.outcome === "ok"
            ? { status: 200, body: toRunReceipt(reversal.run) }
            : runRefusal(reversal);
        }

        const result = await calculateRegularRun(
          tx,
          tenantId,
          actor,
          id,
          processingRestrictionPortAdapter
        );

        return result.outcome === "ok"
          ? {
              status: 200,
              body: toRunReceipt(
                result.run,
                result.hasFindings ? ["CALCULATION_FINDINGS"] : []
              )
            }
          : runRefusal(result);
      },
      projectStoredRunBody
    );
  }
});
