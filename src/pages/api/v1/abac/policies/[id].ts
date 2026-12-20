import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { updatePolicy } from "../../../../../modules/identity-access/application/abac-admin";
import { validateUpdateAbacPolicyInput } from "../../../../../modules/identity-access/domain/abac-admin-validation";
import { invalidatePolicyCache } from "../../../../../modules/identity-access/application/policy-cache";

const UPDATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

type UpdatePrepared = {
  validation: ReturnType<typeof validateUpdateAbacPolicyInput>;
};

/**
 * `PATCH /api/v1/abac/policies/{id}` — update a policy's effect/description
 * and/or enable/disable it (Issue #171). One endpoint backs BOTH the edit form
 * and the enable/disable toggle. High-risk access-control change: gated on
 * `identity_access.access_control.configure` (the access-control administration
 * permission — the only seeded write action for this activity; there is no
 * `update`), audit-logged in the application layer. 404 when the policy does
 * not exist in this tenant.
 *
 * ADR-0193 step 4: `sensitive_write` (the same call can flip an effect or lift
 * a restriction by disabling a policy). The route administers access, so it
 * refuses every machine credential.
 */
export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateUpdateAbacPolicyInput(bodyRead.value) };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const policyId = params.id;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!policyId) {
      return fail(400, "VALIDATION_ERROR", "Policy id is required.");
    }

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "ABAC policy update input is invalid.",
        {},
        validation.errors
      );
    }

    const policy = await updatePolicy(
      tx,
      tenantId,
      auth.context.tenantUserId,
      policyId,
      validation.value,
      correlationId
    );
    if (!policy) return fail(404, "RESOURCE_NOT_FOUND", "Policy not found.");

    // Like the create route: this flat #171 surface writes the same table the
    // Issue #179 evaluator reads through a tenant-keyed cache (an effect or
    // activation change affects the decision). Dropped just before the factory
    // commits; the database version check (Issue #1482) is what keeps the
    // cache correct, so this is a local optimization.
    invalidatePolicyCache(tenantId);

    return ok(policy);
  }
});
