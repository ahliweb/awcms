import { ok } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  editPayRuleVersion,
  getPayRuleVersion
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-rule-store";
import {
  payRuleRefusal,
  readIdempotencyKey,
  readValidatedBody,
  readVersionPath,
  runIdempotent
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayRuleEdit,
  type PayRuleEditInput
} from "../../../../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";

/**
 * `GET /api/v1/hr-payroll/pay-rule-sets/{id}/versions/{versionId}` — one version
 * with its parameters. Amounts and rates are decimal strings. `revision` is what an
 * edit and a publication have to name.
 */
export const GET = defineTenantRoute<{ setId: string; versionId: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => readVersionPath(params),
  authorize: HR_PAYROLL_GUARDS.rules.read,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.read
    );

    if (refused) return refused;

    const version = await getPayRuleVersion(
      tx,
      tenantId,
      prepared.setId,
      prepared.versionId
    );

    return version ? ok(version) : payRuleRefusal({ outcome: "not_found" });
  }
});

/**
 * `PUT /api/v1/hr-payroll/pay-rule-sets/{id}/versions/{versionId}` — replace the
 * terms of a draft. Only its author does that, and the body names the `revision` that
 * was read (409 when it is not the last one). A published version never changes.
 * `Idempotency-Key` required. Audited without the terms.
 */
export const PUT = defineTenantRoute<{
  setId: string;
  versionId: string;
  idempotencyKey: string;
  input: PayRuleEditInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const path = readVersionPath(params);

    if (path instanceof Response) return path;

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePayRuleEdit);

    return input instanceof Response
      ? input
      : { ...path, idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.rules.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.create
    );

    if (refused) return refused;

    const { setId, versionId, input } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_rule_version_edit",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { setId, versionId, input },
      async () => {
        const result = await editPayRuleVersion(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          setId,
          versionId,
          input
        );

        return result.outcome === "ok"
          ? { status: 200, body: result.version }
          : payRuleRefusal(result);
      }
    );
  }
});
