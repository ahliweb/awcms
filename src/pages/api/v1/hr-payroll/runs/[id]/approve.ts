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
 * `POST /api/v1/hr-payroll/runs/{id}/approve` — approve the calculation the caller read,
 * named by `calculationRevision` (409 when the run was calculated again). In both modes
 * refused with 403 for whoever prepared the run, for a person it pays, and on a reversal
 * for whoever asked for it or paid the original, also under another login. High-risk: an enrolled
 * factor, a recent step-up and an `Idempotency-Key`. Audited with the digest of what was
 * approved, never an amount.
 */
export const POST = defineTenantRoute<RunStepPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareRunStep,
  authorize: HR_PAYROLL_GUARDS.runs.approve,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.approve
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    const { id, calculationRevision } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_approve",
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
          "approved",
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
