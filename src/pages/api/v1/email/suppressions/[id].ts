import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { deleteSuppression } from "../../../../../modules/email/application/suppression-directory";

const DELETE_GUARD = {
  moduleKey: "email",
  activityCode: "suppression",
  action: "delete" as const
};

/**
 * `DELETE /api/v1/email/suppressions/{id}` (Issue #499) — a hard delete, unlike template soft-delete: a suppression entry is a live operational flag (bounce/complaint/manual/unsubscribe), not master/config data with a restore workflow.
 *
 * ADR-0193 step 4: default `write` class. A machine credential cannot delete
 * (outside the ADR-0092 write ceiling), as before.
 */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  authorize: DELETE_GUARD,
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const suppressionId = params.id;
    const correlationId = locals.correlationId;

    if (!suppressionId) {
      return fail(400, "VALIDATION_ERROR", "Suppression id is required.");
    }

    const deleted = await deleteSuppression(tx, tenantId, suppressionId);

    if (!deleted) {
      return fail(404, "RESOURCE_NOT_FOUND", "Suppression entry not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "email",
      action: "suppression_deleted",
      resourceType: "email_suppression",
      resourceId: suppressionId,
      severity: "warning",
      message: `Suppression entry removed: reason=${deleted.reason}.`,
      attributes: { reason: deleted.reason },
      correlationId
    });

    return ok({ id: suppressionId, deleted: true });
  }
});
