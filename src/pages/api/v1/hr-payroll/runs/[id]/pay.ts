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
 * `POST /api/v1/hr-payroll/runs/{id}/pay` — record that a finalized run was paid. It calls
 * no bank and moves no money. Names the `calculationRevision` the caller read (409 when it
 * is another one; the database itself does not ask a payment for it). Refused with 403 for
 * whoever approved the run and for a person it pays, and when the run is `strict` for
 * whoever prepared or finalized it. 409 while a reversal of the run is open, and when a payout account of an
 * employee the run pays changed after the approval. High-risk: an
 * enrolled factor, a recent step-up and an `Idempotency-Key`. Audited.
 */
export const POST = defineTenantRoute<RunStepPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareRunStep,
  authorize: HR_PAYROLL_GUARDS.runs.pay,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.pay
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    const { id, calculationRevision } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_pay",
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
          "paid",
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
