import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  softDeleteRole,
  updateRole
} from "../../../../modules/identity-access/application/role-admin";
import {
  validateDeleteRoleInput,
  validateUpdateRoleInput
} from "../../../../modules/identity-access/domain/role-admin-validation";

// Role CRUD authorizes on `configure` ("Manage roles and role permissions") —
// the catalogued, owner-granted, HIGH_RISK action.
const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

type UpdatePrepared = {
  validation: ReturnType<typeof validateUpdateRoleInput>;
};

/**
 * `PATCH /api/v1/roles/{id}` — rename a role (`role_name`) (Issue #171).
 * HIGH-RISK: gated on `identity_access.access_control.configure`, audited by
 * `updateRole`. 404 if the role does not exist or is soft-deleted.
 *
 * ADR-0193 step 4: default `write` class (a rename grants nothing). The route
 * administers access, so it refuses every machine credential.
 */
export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateUpdateRoleInput(bodyRead.value) };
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
        "Role update input is invalid.",
        {},
        validation.errors
      );
    }

    const role = await updateRole(
      tx,
      tenantId,
      auth.context.tenantUserId,
      roleId,
      validation.value,
      correlationId
    );
    if (!role) return fail(404, "RESOURCE_NOT_FOUND", "Role not found.");

    return ok(role);
  }
});

type DeletePrepared = {
  validation: ReturnType<typeof validateDeleteRoleInput>;
};

/**
 * `DELETE /api/v1/roles/{id}` — soft-delete a role (Issue #171). HIGH-RISK:
 * gated on `identity_access.access_control.configure`, audited by
 * `softDeleteRole`. `is_system` roles are refused with 409. An optional
 * `reason` in the body is echoed into the audit event.
 *
 * ADR-0193 step 4: default `write` class (soft delete is containment: the role
 * stops conferring access). The route administers access, so it refuses every
 * machine credential.
 */
export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateDeleteRoleInput(bodyRead.value) };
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
        "Role delete input is invalid.",
        {},
        validation.errors
      );
    }

    const result = await softDeleteRole(
      tx,
      tenantId,
      auth.context.tenantUserId,
      roleId,
      validation.value.reason,
      correlationId
    );

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Role not found.");
    }
    if (result.outcome === "system_blocked") {
      return fail(
        409,
        "ROLE_SYSTEM_PROTECTED",
        "System roles cannot be deleted."
      );
    }

    return ok({ id: roleId, status: "deleted" });
  }
});
