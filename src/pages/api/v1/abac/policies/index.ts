import { created, fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { listAbacPolicies } from "../../../../../modules/identity-access/application/access-directory";
import {
  createPolicy,
  DuplicatePolicyCodeError
} from "../../../../../modules/identity-access/application/abac-admin";
import { validateCreateAbacPolicyInput } from "../../../../../modules/identity-access/domain/abac-admin-validation";
import { invalidatePolicyCache } from "../../../../../modules/identity-access/application/policy-cache";

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "read" as const
};
const CREATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

/**
 * `GET /api/v1/abac/policies` — the tenant's ABAC policies (Issue #166).
 * Read-only. Gated on `identity_access.access_control.read`.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const items = await listAbacPolicies(tx, tenantId);
    return ok({ items });
  }
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateAbacPolicyInput>;
};

/**
 * `POST /api/v1/abac/policies` — author a new ABAC policy (Issue #171).
 * High-risk access-control change: gated on
 * `identity_access.access_control.configure` (the access-control
 * administration permission — the only seeded write action for this activity;
 * there is no `create`), audit-logged in the application layer. A duplicate
 * `policyCode` surfaces as 409.
 *
 * ADR-0193 step 4: default `write` class (a new policy adds a constraint or an
 * inert row; it grants nothing). The route administers access, so it refuses
 * every machine credential.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateCreateAbacPolicyInput(bodyRead.value) };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "ABAC policy input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const policy = await createPolicy(
        tx,
        tenantId,
        auth.context.tenantUserId,
        validation.value,
        correlationId
      );

      // This flat #171 surface writes the SAME `awcms_abac_policies` table the
      // Issue #179 evaluator reads through a tenant-keyed cache, so a policy
      // authored here must drop this process's entry. The route factory
      // commits after the handler returns, so this runs just before the commit
      // rather than after it. That is safe: the cache is version-checked
      // against the database on every authorization (Issue #1482), so a
      // snapshot re-cached in the gap is tagged with the old version and is
      // reloaded once the commit is visible; the call is a local optimization,
      // never what makes the cache correct.
      invalidatePolicyCache(tenantId);

      return created(policy);
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // Caught INSIDE the transaction on purpose: `DuplicatePolicyCodeError` is
      // not a `Bun.SQL.PostgresError` here, so `tenant-context.ts`'s
      // client-input carve-out would not recognise it and a burst of duplicate
      // submits would count toward the shared circuit breaker. Returning 409
      // from in here is safe because `createPolicy` ran the failing INSERT in a
      // savepoint: the transaction is still valid and commits normally.
      if (error instanceof DuplicatePolicyCodeError) {
        return fail(409, "POLICY_CODE_ALREADY_EXISTS", error.message);
      }
      throw error;
    }
  }
});
