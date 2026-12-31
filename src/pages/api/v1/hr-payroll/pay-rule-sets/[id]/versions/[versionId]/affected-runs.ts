import { ok } from "../../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../../modules/_shared/tenant-route";
import { getPayRuleRunImpact } from "../../../../../../../../modules/hr-payroll/application/hr-payroll-pay-rule-store";
import {
  payRuleRefusal,
  readVersionPath
} from "../../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";

/**
 * `GET /api/v1/hr-payroll/pay-rule-sets/{id}/versions/{versionId}/affected-runs` — of
 * a draft: the finalized runs its publication has to decide on. Of a published version:
 * what was decided. Id, period and state of a run only: no person who is paid and no
 * amount. It needs the permission that publishes, because it shows payroll runs to
 * somebody who may not hold `runs.read`.
 */
export const GET = defineTenantRoute<{ setId: string; versionId: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => readVersionPath(params),
  authorize: HR_PAYROLL_GUARDS.rules.publish,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.publish
    );

    if (refused) return refused;

    const impact = await getPayRuleRunImpact(
      tx,
      tenantId,
      prepared.setId,
      prepared.versionId
    );

    return impact
      ? ok(impact, {}, { "cache-control": "private, no-store" })
      : payRuleRefusal({ outcome: "not_found" });
  }
});
