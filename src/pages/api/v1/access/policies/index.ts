import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { validateAbacPolicyInput } from "../../../../../modules/identity-access/domain/abac-policy";
import {
  insertAbacPolicy,
  listAbacPolicies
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
  handler: async ({ tx, tenantId }) => {
    const policies = await listAbacPolicies(tx, tenantId);
    return ok({ policies });
  }
});

type CreatePrepared = {
  // The raw body is kept next to its validation: `isActive` is read from it.
  body: Record<string, unknown> | null | undefined;
  validation: ReturnType<typeof validateAbacPolicyInput>;
};

/**
 * `POST /api/v1/access/policies` — author an ABAC policy from the DSL.
 *
 * ADR-0193 step 4: default `write` class (a new policy adds a constraint or an
 * inert row; it grants nothing). The route administers access, so it refuses
 * every machine credential.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<Record<string, unknown>>(request);
    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    // The crux: only VALID DSL can ever be stored. An invalid condition AST,
    // unknown attribute/operator, or wrong value type is rejected here before any
    // write — so an invalid policy can never exist, let alone be enabled.
    return {
      body: bodyRead.value,
      validation: validateAbacPolicyInput(bodyRead.value)
    };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared }) => {
    const { body, validation } = prepared;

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

    // Create disabled by default (authored, then explicitly enabled) unless the
    // caller opts into create-and-enable. Enabling is safe because the DSL is
    // already validated above.
    const isActive =
      body && typeof body.isActive === "boolean" ? body.isActive : false;

    const duplicate = await tx`
      SELECT 1 FROM awcms_abac_policies
      WHERE tenant_id = ${tenantId} AND policy_code = ${input.policyCode}
    `;
    if (duplicate[0]) {
      return fail(
        409,
        "RESOURCE_CONFLICT",
        "A policy with that policyCode already exists."
      );
    }

    const record = await insertAbacPolicy(tx, tenantId, input, isActive);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "create",
      resourceType: "abac_policy",
      resourceId: record.id,
      severity: "warning",
      message: "ABAC policy created.",
      attributes: {
        policyCode: record.policyCode,
        effect: record.effect,
        moduleKey: record.moduleKey,
        activityCode: record.activityCode,
        action: record.action,
        resourceType: record.resourceType,
        dslVersion: record.dslVersion,
        priority: record.priority,
        isActive: record.isActive
      }
    });

    // Drop this process's cached policies. The route factory commits after the
    // handler returns, so this runs just before the commit rather than after
    // it; that is safe because the cache is version-checked against the
    // database on every authorization (Issue #1482), so the call is a local
    // optimization and never what makes the cache correct.
    invalidatePolicyCache(tenantId);

    return ok({ policy: record });
  }
});
