import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { requestReversal } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-lifecycle-store";
import {
  projectStoredRunBody,
  toRunReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-run-receipt";
import { runRefusal } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validateReversal,
  type ReversalInput
} from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/runs/{id}/reversal` — ask for the reversal of a finalized or
 * paid run. It creates an empty draft of kind `reversal` in the open period `periodId`,
 * which is the period of the original or a later one; without an open period the request is
 * refused (409). Somebody else calculates it and somebody else approves it; the person who
 * asked may finalize it, and only then the original is `reversed`. Refused with 403 for
 * whoever paid the original and for a person it pays, also under another login. High-risk:
 * an enrolled factor, a recent step-up and an `Idempotency-Key`. Audited at `critical`; the
 * `reasonCode` is kept in that audit row only.
 */
export const POST = defineTenantRoute<{
  id: string;
  idempotencyKey: string;
  input: ReversalInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(request, validateReversal);

    return input instanceof Response ? input : { id, idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.runs.reverse,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.reverse
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    const { id, input } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_run_reversal",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id, ...input },
      async () => {
        const result = await requestReversal(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          id,
          input
        );

        return result.outcome === "ok"
          ? { status: 201, body: toRunReceipt(result.run) }
          : runRefusal(result);
      },
      projectStoredRunBody
    );
  }
});
