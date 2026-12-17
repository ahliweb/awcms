import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { validateAbacPolicyInput } from "../../../../../modules/identity-access/domain/abac-policy";
import {
  getAbacPolicyById,
  updateAbacPolicy
} from "../../../../../modules/identity-access/application/abac-policy-directory";
import { invalidatePolicyCache } from "../../../../../modules/identity-access/application/policy-cache";

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "abac_policies",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "abac_policies",
  action: "configure" as const
};

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, params }) => {
    const id = params.id;
    if (!id) {
      return fail(400, "VALIDATION_ERROR", "Policy id is required.");
    }

    const policy = await getAbacPolicyById(tx, tenantId, id);
    if (!policy) {
      return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");
    }
    return ok({ policy });
  }
});

type UpdatePrepared = {
  validation: ReturnType<typeof validateAbacPolicyInput>;
};

/**
 * `PUT /api/v1/access/policies/{id}` — replace an ABAC policy.
 *
 * ADR-0193 step 4: `sensitive_write` (it can flip an effect or lift a
 * restriction). The route administers access, so it refuses every machine
 * credential.
 */
export const PUT = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<Record<string, unknown>>(request);
    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateAbacPolicyInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared }) => {
    const id = params.id;
    if (!id) {
      return fail(400, "VALIDATION_ERROR", "Policy id is required.");
    }

    const { validation } = prepared;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "ABAC policy is invalid.",
        {},
        validation.errors
      );
    }
    const input = validation.value;

    const existing = await getAbacPolicyById(tx, tenantId, id);
    if (!existing) {
      return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");
    }

    // If the policyCode changed, guard against colliding with another row.
    if (input.policyCode !== existing.policyCode) {
      const duplicate = await tx`
        SELECT 1 FROM awcms_abac_policies
        WHERE tenant_id = ${tenantId} AND policy_code = ${input.policyCode}
          AND id <> ${id}
      `;
      if (duplicate[0]) {
        return fail(
          409,
          "RESOURCE_CONFLICT",
          "A policy with that policyCode already exists."
        );
      }
    }

    const record = await updateAbacPolicy(tx, tenantId, id, input);
    if (!record) {
      return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "configure",
      resourceType: "abac_policy",
      resourceId: record.id,
      severity: "warning",
      message: "ABAC policy updated.",
      attributes: {
        policyCode: record.policyCode,
        effect: record.effect,
        moduleKey: record.moduleKey,
        activityCode: record.activityCode,
        action: record.action,
        resourceType: record.resourceType,
        dslVersion: record.dslVersion,
        priority: record.priority
      }
    });

    // Local optimization, dropped just before the factory commits (see
    // `POST /api/v1/access/policies`): the database version check keeps the
    // cache correct.
    invalidatePolicyCache(tenantId);

    return ok({ policy: record });
  }
});
