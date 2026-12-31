import { defineTenantRoute } from "../../../../../../../../modules/_shared/tenant-route";
import { publishPayRuleVersion } from "../../../../../../../../modules/hr-payroll/application/hr-payroll-pay-rule-store";
import {
  payRuleRefusal,
  readIdempotencyKey,
  readValidatedBody,
  readVersionPath,
  runIdempotent
} from "../../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayRulePublication,
  type PayRulePublicationInput
} from "../../../../../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";
import { requireStepUp } from "../../../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/pay-rule-sets/{id}/versions/{versionId}/publish` — put a
 * draft into force. The body names the `revision` that was read and one decision, with
 * a reason, per finalized run the version affects (see `affected-runs`). A decision is
 * a record: it starts no reversal.
 *
 * Refused with 403 for the author and the last editor, also under another login; with
 * 409 when the draft was edited since, and when the decisions are not exactly the
 * affected runs, with the list of them. Needs a recent step-up (ADR-0141 section 6). `Idempotency-Key` required. Audited without
 * the terms and the reasons.
 */
export const POST = defineTenantRoute<{
  setId: string;
  versionId: string;
  idempotencyKey: string;
  input: PayRulePublicationInput;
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

    const input = await readValidatedBody(request, validatePayRulePublication);

    return input instanceof Response
      ? input
      : { ...path, idempotencyKey, input };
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

    const { setId, versionId, input } = prepared;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_rule_version_publish",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { setId, versionId, input },
      async () => {
        const result = await publishPayRuleVersion(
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
