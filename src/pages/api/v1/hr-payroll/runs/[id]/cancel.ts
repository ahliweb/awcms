import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { cancelRun } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-lifecycle-store";
import {
  projectStoredRunBody,
  toRunReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-run-receipt";
import { runRefusal } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validateRunCancel } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `POST /api/v1/hr-payroll/runs/{id}/cancel` — cancel a draft, calculated or approved run
 * for good, with a `reasonCode` and an `Idempotency-Key`. A finalized run is reversed
 * instead (409). A person the run pays may cancel it: that pays nobody. Canceling a
 * reversal keeps the original payment standing, so neither a person the original run pays
 * nor the person who paid it may cancel a reversal (403). High-risk, audited; `critical`
 * for a reversal.
 */
export const POST = defineTenantRoute<{
  id: string;
  idempotencyKey: string;
  input: { reasonCode: string };
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(request, validateRunCancel);

    return input instanceof Response ? input : { id, idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.runs.cancel,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.cancel
    );

    if (refused) return refused;

    const { id, input } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_cancel",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id, ...input },
      async () => {
        const result = await cancelRun(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          id,
          input.reasonCode
        );

        return result.outcome === "ok"
          ? { status: 200, body: toRunReceipt(result.run) }
          : runRefusal(result);
      },
      projectStoredRunBody
    );
  }
});
