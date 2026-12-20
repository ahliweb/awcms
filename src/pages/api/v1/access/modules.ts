import { ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "read" as const
};

/**
 * `GET /api/v1/access/modules` — the permission catalog grouped by module:
 * every `(moduleKey, activityCode, action)` a role can be granted. Read-only.
 * Guarded by `identity_access.access_control.read` (reading roles,
 * permissions, and decision logs) — distinct from `GET /api/v1/modules`, the
 * module-management catalog of registered modules and their lifecycle state.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx }) => {
    const rows = await tx`
      SELECT module_key, activity_code, action, description
      FROM awcms_permissions
      ORDER BY module_key, activity_code, action
    `;

    type PermissionRow = {
      module_key: string;
      activity_code: string;
      action: string;
      description: string | null;
    };

    return ok({
      modules: (rows as PermissionRow[]).map((row) => ({
        moduleKey: row.module_key,
        activityCode: row.activity_code,
        action: row.action,
        description: row.description ?? undefined
      }))
    });
  }
});
