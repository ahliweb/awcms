import { RoleNotWithinHoldingsError } from "../../../../../modules/identity-access/application/granter-bounds";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  DuplicateRoleCodeError,
  restoreRole
} from "../../../../../modules/identity-access/application/role-admin";

// Restore authorizes on `configure` ("Manage roles and role permissions") —
// the catalogued, owner-granted, HIGH_RISK action.
const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

/**
 * `POST /api/v1/roles/{id}/restore` — restore a soft-deleted role (Issue #171,
 * same precedent as `POST /profiles/{id}/restore` and
 * `POST /email/templates/{id}/restore`). HIGH-RISK: gated on
 * `identity_access.access_control.configure`, audited by `restoreRole`. 404 if
 * the role is not currently soft-deleted (idempotent-safe on retry). 409 if its
 * `role_code` was re-used by a live role while it was deleted.
 *
 * ADR-0193 step 4: `sensitive_write` (a restored role confers its permissions
 * on its holders again, so it is bounded by the granter's holdings like a
 * grant). The route confers access, so it refuses every machine credential.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const roleId = params.id;
    const correlationId = locals.correlationId;

    if (!roleId) return fail(400, "VALIDATION_ERROR", "Role id is required.");

    try {
      const role = await restoreRole(
        tx,
        tenantId,
        auth.context.tenantUserId,
        roleId,
        correlationId
      );
      if (!role) {
        return fail(
          404,
          "RESOURCE_NOT_FOUND",
          "Role not found or not currently soft-deleted."
        );
      }
      return ok(role);
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // Caught INSIDE the transaction: the unique violation that produced this
      // error ran in a savepoint inside `restoreRole`, so the transaction is
      // still valid and the 409 commits normally.
      if (error instanceof RoleNotWithinHoldingsError) {
        return fail(409, "ROLE_NOT_WITHIN_HOLDINGS", error.message);
      }
      if (error instanceof DuplicateRoleCodeError) {
        return fail(409, "ROLE_CODE_ALREADY_EXISTS", error.message);
      }
      throw error;
    }
  }
});
