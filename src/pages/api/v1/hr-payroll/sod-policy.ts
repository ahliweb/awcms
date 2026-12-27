import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../modules/hr-payroll/application/hr-payroll-route-support";
import {
  getSodPolicy,
  setSodPolicy
} from "../../../../modules/hr-payroll/application/hr-payroll-sod-policy-store";
import { refuseScopeConfinedCaller } from "../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validateSodPolicy,
  type SodPolicyInput
} from "../../../../modules/hr-payroll/domain/hr-payroll-validation";
import { requireStepUp } from "../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `GET /api/v1/hr-payroll/sod-policy` — the segregation-of-duties mode of this
 * tenant. `strict` with a null `updatedAt` means it was never set.
 */
export const GET = defineTenantRoute<Record<string, never>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: () => ({}),
  authorize: HR_PAYROLL_GUARDS.sodPolicy.read,
  handler: async ({ tx, tenantId, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.sodPolicy.read
    );

    if (refused) return refused;

    return ok(await getSodPolicy(tx, tenantId));
  }
});

/**
 * `PUT /api/v1/hr-payroll/sod-policy` — set the mode (ADR-0136). High-risk and
 * audited at `critical` with the mode before and after. `relaxed` lets one person
 * calculate, finalize and pay; the approver stays a different person in both
 * modes. The permission needs an enrolled factor, and relaxing also needs a fresh
 * step-up (403 `STEP_UP_REQUIRED`); tightening does not. `Idempotency-Key` and a
 * `reasonCode` are required.
 */
export const PUT = defineTenantRoute<{
  idempotencyKey: string;
  input: SodPolicyInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validateSodPolicy);

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.sodPolicy.configure,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.sodPolicy.configure
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_sod_policy_put",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => {
        const result = await setSodPolicy(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input,
          async () => (await requireStepUp(tx, tenantId, tokenHash, now)).ok
        );

        return result.outcome === "ok"
          ? {
              status: 200,
              body: { changed: result.changed, ...result.policy }
            }
          : fail(
              403,
              "STEP_UP_REQUIRED",
              "Relaxing the segregation of duties requires recent multi-factor verification. Complete a step-up and retry."
            );
      }
    );
  }
});
