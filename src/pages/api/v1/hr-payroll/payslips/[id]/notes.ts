import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  projectStoredPayslipNoteBody,
  toPayslipNoteReceipt
} from "../../../../../../modules/hr-payroll/application/hr-payroll-payslip-receipt";
import { payslipNotFound } from "../../../../../../modules/hr-payroll/application/hr-payroll-payslip-route-support";
import { addPayslipNote } from "../../../../../../modules/hr-payroll/application/hr-payroll-payslip-store";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { validatePayslipNote } from "../../../../../../modules/hr-payroll/domain/hr-payroll-validation";
import { getMfaStatus } from "../../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

type Prepared = { id: string; idempotencyKey: string; note: string };

/**
 * `POST /api/v1/hr-payroll/payslips/{id}/notes` — append a correction note to a released
 * payslip; the payslip itself does not change. Nobody annotates a payslip that pays
 * them. `Idempotency-Key` required; a person with an enrolled factor needs a recent
 * step-up. The answer and the audit row carry ids, never the text.
 */
export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ params, request }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(request, validatePayslipNote);

    return input instanceof Response ? input : { id, idempotencyKey, ...input };
  },
  authorize: HR_PAYROLL_GUARDS.payslipNotes.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payslipNotes.create
    );

    if (refused) return refused;

    const mfa = await getMfaStatus(tx, tenantId, auth.context.identityId);

    if (mfa.enabled) {
      const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

      if (!stepUp.ok) return stepUp.denied;
    }

    const { id, note } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_payslip_note",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id, note },
      async () => {
        const result = await addPayslipNote(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          id,
          note,
          mfa.enabled ? "satisfied" : "not_enrolled"
        );

        switch (result.outcome) {
          case "ok":
            return {
              status: 201,
              body: toPayslipNoteReceipt({ ...result.note, payslipId: id })
            };
          case "not_found":
            return payslipNotFound();
          case "not_released":
            return fail(
              409,
              "PAYSLIP_NOT_RELEASED",
              "A note is added once the payment is recorded and the employee can see the payslip."
            );
          case "own_payslip":
            return fail(
              403,
              "OWN_PAYSLIP_FORBIDDEN",
              "Nobody annotates a payslip that pays them."
            );
          case "limit_reached":
            return fail(
              409,
              "PAYSLIP_NOTE_LIMIT",
              "This payslip holds as many notes as a payslip may."
            );
        }
      },
      projectStoredPayslipNoteBody
    );
  }
});
