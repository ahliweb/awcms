import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  createPayRuleSet,
  listPayRuleSets
} from "../../../../../modules/hr-payroll/application/hr-payroll-pay-rule-store";
import {
  payRuleRefusal,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayRuleSet,
  type PayRuleSetInput
} from "../../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";

/**
 * `GET /api/v1/hr-payroll/pay-rule-sets` — the pay rule sets of the tenant, newest
 * first, keyset paginated (`?cursor=`). No person who is paid and no amount.
 */
export const GET = defineTenantRoute<{
  cursor: ReturnType<typeof decodeKeysetCursor>;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const text = url.searchParams.get("cursor");
    const cursor = text ? decodeKeysetCursor(text) : null;

    return text && !cursor
      ? fail(400, "VALIDATION_ERROR", "cursor is not valid.")
      : { cursor };
  },
  authorize: HR_PAYROLL_GUARDS.rules.read,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.read
    );

    if (refused) return refused;

    return ok(
      await listPayRuleSets(tx, tenantId, prepared.cursor ?? undefined)
    );
  }
});

/**
 * `POST /api/v1/hr-payroll/pay-rule-sets` — create a set: a code, the date that
 * picks a version, and the element kind and code of the run line it produces. None
 * of them ever changes, and a tenant has at most 200 sets.
 * `Idempotency-Key` required. Audited.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: PayRuleSetInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePayRuleSet);

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.rules.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_rule_set_create",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => {
        const result = await createPayRuleSet(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input
        );

        return result.outcome === "ok"
          ? { status: 201, body: result.ruleSet }
          : payRuleRefusal(result);
      }
    );
  }
});
