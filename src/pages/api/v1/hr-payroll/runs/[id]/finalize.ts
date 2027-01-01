import { processingRestrictionPortAdapter } from "../../../../../../modules/data-lifecycle/application/processing-restriction-port-adapter";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { runIdempotent } from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { takeRunStep } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-lifecycle-store";
import {
  projectStoredRunBody,
  toRunReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-run-receipt";
import {
  prepareRunStep,
  runRefusal,
  type RunStepPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-run-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/runs/{id}/finalize` — finalize an approved run, or an approved
 * reversal, which also turns the run it undoes into `reversed`. Names the
 * `calculationRevision` the caller read (409 when it is another one). Refused with 403 for a person the run pays
 * and, when the run is `strict`, for whoever prepared it. 409 when a payout account of an
 * employee the run pays changed after the approval. High-risk: an enrolled factor, a
 * recent step-up and an `Idempotency-Key`. Audited; the end of the original run has its own
 * `critical` row.
 */
export const POST = defineTenantRoute<RunStepPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareRunStep,
  authorize: HR_PAYROLL_GUARDS.runs.finalise,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.finalise
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    const { id, calculationRevision } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_finalize",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id, calculationRevision },
      async () => {
        const result = await takeRunStep(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          id,
          "finalized",
          calculationRevision,
          processingRestrictionPortAdapter
        );

        return result.outcome === "ok"
          ? { status: 200, body: toRunReceipt(result.run) }
          : runRefusal(result);
      },
      projectStoredRunBody
    );
  }
});
