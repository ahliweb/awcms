import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  setTenantUserStatus,
  validateSetStatusInput
} from "../../../../modules/identity-access/application/user-admin";

/**
 * Guarded on `identity_access.access_control.configure` ("Manage roles and role
 * permissions", seeded in `sql/005`). Deactivating a tenant user revokes all of
 * their access, so it is gated by the heaviest identity_access admin permission
 * the seed provides — there is no `access_control.update` permission in the
 * catalogue, so guarding on `update` would deny even the owner (who is granted
 * every SEEDED permission and nothing more). See `user-admin.ts`.
 */
const UPDATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

type SetStatusPrepared = {
  validation: ReturnType<typeof validateSetStatusInput>;
};

/**
 * `PATCH /api/v1/users/{id}` — activate / deactivate a tenant user by setting
 * `status` to `active` / `inactive` (there is no `deleted_at` on
 * `awcms_tenant_users`). High-risk: audited. Cookie or bearer auth.
 *
 * ADR-0193 step 4: default `write` class. The same route deactivates (the
 * containment an operator needs in bulk during an incident) and re-activates an
 * existing, already-granted user, which confers no new role. The route
 * administers access, so it refuses every machine credential.
 */
export const PATCH = defineTenantRoute<SetStatusPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateSetStatusInput(bodyRead.value) };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const tenantUserId = params.id;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!tenantUserId) {
      return fail(400, "VALIDATION_ERROR", "User id is required.");
    }

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "User status input is invalid.",
        {},
        validation.errors
      );
    }

    const result = await setTenantUserStatus(
      tx,
      tenantId,
      auth.context.tenantUserId,
      tenantUserId,
      validation.value.status,
      correlationId
    );

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "User not found.");
    }
    if (result.outcome === "self_blocked") {
      return fail(
        409,
        "CANNOT_DEACTIVATE_SELF",
        "You cannot deactivate your own account."
      );
    }
    if (result.outcome === "last_admin_blocked") {
      return fail(
        409,
        "USER_LAST_ADMIN_PROTECTED",
        "Cannot deactivate the last active administrator."
      );
    }

    return ok(result.record);
  }
});
