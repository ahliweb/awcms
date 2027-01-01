import { ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  getPayCalculationSettings,
  setPayCalculationSettings
} from "../../../../modules/hr-payroll/application/hr-payroll-pay-calculation-store";
import {
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayCalculationSettings,
  type PayCalculationSettingsInput
} from "../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";
import { requireStepUp } from "../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `GET /api/v1/hr-payroll/pay-calculation-settings` — what the tenant states for the
 * calculation of a run. Every field is `null` while it was never stated.
 */
export const GET = defineTenantRoute<Record<string, never>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: () => ({}),
  authorize: HR_PAYROLL_GUARDS.rules.read,
  handler: async ({ tx, tenantId, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.read
    );

    if (refused) return refused;

    return ok(await getPayCalculationSettings(tx, tenantId));
  }
});

/**
 * `PUT /api/v1/hr-payroll/pay-calculation-settings` — state whether base pay counts in the
 * gross and the taxable base, and the unit a prorated base pay is rounded to. It changes
 * what people are paid, so it takes the permission that publishes rules, with a recent
 * step-up. `Idempotency-Key` required. Audited.
 */
export const PUT = defineTenantRoute<{
  idempotencyKey: string;
  input: PayCalculationSettingsInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(
      request,
      validatePayCalculationSettings
    );

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.rules.publish,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.publish
    );

    if (refused) return refused;

    const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

    if (!stepUp.ok) return stepUp.denied;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_calculation_settings_put",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => {
        const result = await setPayCalculationSettings(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input
        );

        return {
          status: 200,
          body: { changed: result.changed, ...result.settings }
        };
      }
    );
  }
});
