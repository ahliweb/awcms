import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { restoreEmailTemplate } from "../../../../../../modules/email/application/email-template-directory";

const RESTORE_GUARD = {
  moduleKey: "email",
  activityCode: "template",
  action: "restore" as const
};

/**
 * `POST /api/v1/email/templates/{id}/restore` — dedicated `restore` action (Issue #498, same precedent as `POST /profiles/{id}/restore`, Issue 10.1). 404 if the template is not currently soft-deleted. Idempotent-safe: retrying after a successful restore is a 404, not a duplicate restore.
 *
 * ADR-0193 step 4: default `write` class. A machine credential cannot restore
 * (outside the ADR-0092 write ceiling), as before.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  authorize: RESTORE_GUARD,
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const templateId = params.id;
    const correlationId = locals.correlationId;

    if (!templateId) {
      return fail(400, "VALIDATION_ERROR", "Template id is required.");
    }

    const template = await restoreEmailTemplate(
      tx,
      tenantId,
      auth.context.tenantUserId,
      templateId
    );

    if (!template) {
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Email template not found or not currently soft-deleted."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "email",
      action: "restore",
      resourceType: "email_template",
      resourceId: templateId,
      severity: "warning",
      message: `Email template restored: ${template.templateKey}.`,
      correlationId
    });

    return ok(template);
  }
});
