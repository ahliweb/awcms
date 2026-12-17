import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  getAbacPolicyById,
  setAbacPolicyActive
} from "../../../../../../modules/identity-access/application/abac-policy-directory";
import { invalidatePolicyCache } from "../../../../../../modules/identity-access/application/policy-cache";

const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "abac_policies",
  action: "configure" as const
};

/**
 * `POST /api/v1/access/policies/{id}/disable` — disable an ABAC policy.
 *
 * ADR-0193 step 4: `sensitive_write` (disabling lifts a restriction). The route
 * administers access, so it refuses every machine credential.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, params }) => {
    const id = params.id;
    if (!id) {
      return fail(400, "VALIDATION_ERROR", "Policy id is required.");
    }

    const existing = await getAbacPolicyById(tx, tenantId, id);
    if (!existing) {
      return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");
    }

    const record = await setAbacPolicyActive(tx, tenantId, id, false);
    if (!record) {
      return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "disable",
      resourceType: "abac_policy",
      resourceId: record.id,
      severity: "warning",
      message: "ABAC policy disabled.",
      attributes: { policyCode: record.policyCode, effect: record.effect }
    });

    // Local optimization, dropped just before the factory commits (see
    // `POST /api/v1/access/policies`): the database version check keeps the
    // cache correct.
    invalidatePolicyCache(tenantId);

    return ok({ policy: record });
  }
});
