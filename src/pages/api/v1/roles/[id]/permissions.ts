import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  DuplicateRolePermissionError,
  grantPermissionToRole,
  PermissionNotFoundError,
  revokePermissionFromRole
} from "../../../../../modules/identity-access/application/role-admin";
import { RoleNotWithinHoldingsError } from "../../../../../modules/identity-access/application/granter-bounds";
import { validatePermissionRefInput } from "../../../../../modules/identity-access/domain/role-admin-validation";

// Role↔permission management authorizes on `configure` ("Manage roles and role
// permissions") — the catalogued, owner-granted, HIGH_RISK action.
const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

type PermissionRefPrepared = {
  validation: ReturnType<typeof validatePermissionRefInput>;
};

/**
 * `POST /api/v1/roles/{id}/permissions` — grant a catalogued permission
 * (`permissionId`) to the role (Issue #171). HIGH-RISK: gated on
 * `identity_access.access_control.configure`, audited by
 * `grantPermissionToRole`. 404 if the role is absent/deleted; 409 if the grant
 * already exists; 400 if `permissionId` is unknown.
 *
 * ADR-0193 step 4: `sensitive_write` (it grants a permission to a role). The
 * route confers access, so it refuses every machine credential.
 */
export const POST = defineTenantRoute<PermissionRefPrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validatePermissionRefInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const roleId = params.id;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!roleId) return fail(400, "VALIDATION_ERROR", "Role id is required.");

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Permission grant input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const result = await grantPermissionToRole(
        tx,
        tenantId,
        auth.context.tenantUserId,
        roleId,
        validation.value.permissionId,
        correlationId
      );
      if (result.outcome === "role_not_found") {
        return fail(404, "RESOURCE_NOT_FOUND", "Role not found.");
      }
      if (result.outcome === "system_blocked") {
        return fail(
          409,
          "ROLE_SYSTEM_PROTECTED",
          "System roles have an immutable permission set."
        );
      }
      // PROJECT_STATE §4 R8. Not an escalation that got through — the runtime
      // gate (ADR-0053) always refused these. What was missing is that the
      // grant APPEARED to have been made, which makes the role's permission
      // list a wrong answer to "who can do what".
      if (result.outcome === "platform_scope_blocked") {
        return fail(
          409,
          "PLATFORM_SCOPE_REQUIRED",
          "This permission is platform-scoped and may only be held by the platform tenant."
        );
      }
      return ok({ roleId, permissionId: validation.value.permissionId });
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // Caught INSIDE the transaction. `DuplicateRolePermissionError` follows the
      // 23505 and `PermissionNotFoundError` the 23503 of an INSERT that
      // `grantPermissionToRole` ran in a savepoint — the transaction is still
      // valid and the 4xx commits normally. The refusal rows written before a
      // granter-bound refusal (ADR-0191) commit with the 409.
      if (error instanceof DuplicateRolePermissionError) {
        return fail(409, "ROLE_PERMISSION_ALREADY_GRANTED", error.message);
      }
      if (error instanceof RoleNotWithinHoldingsError) {
        return fail(409, "ROLE_NOT_WITHIN_HOLDINGS", error.message);
      }
      if (error instanceof PermissionNotFoundError) {
        return fail(400, "VALIDATION_ERROR", error.message, {}, [
          { field: "permissionId", message: error.message }
        ]);
      }
      throw error;
    }
  }
});

/**
 * `DELETE /api/v1/roles/{id}/permissions` — revoke a permission
 * (`permissionId`) from the role (Issue #171). HIGH-RISK: gated on
 * `identity_access.access_control.configure`, audited by
 * `revokePermissionFromRole`. 404 if the role is absent/deleted or the grant
 * does not exist.
 *
 * ADR-0193 step 4: default `write` class (revocation is containment, per the
 * 2026-12-17 owner decision). The route administers access, so it refuses every
 * machine credential.
 */
export const DELETE = defineTenantRoute<PermissionRefPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validatePermissionRefInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const roleId = params.id;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!roleId) return fail(400, "VALIDATION_ERROR", "Role id is required.");

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Permission revoke input is invalid.",
        {},
        validation.errors
      );
    }

    const result = await revokePermissionFromRole(
      tx,
      tenantId,
      auth.context.tenantUserId,
      roleId,
      validation.value.permissionId,
      correlationId
    );

    if (result.outcome === "role_not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Role not found.");
    }
    if (result.outcome === "system_blocked") {
      return fail(
        409,
        "ROLE_SYSTEM_PROTECTED",
        "System roles have an immutable permission set."
      );
    }
    if (result.outcome === "grant_not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Permission grant not found.");
    }

    return ok({ roleId, permissionId: validation.value.permissionId });
  }
});
