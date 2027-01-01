import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchTemplateById,
  softDeleteTemplate,
  updateTemplate
} from "../../../../../modules/blog-content/application/template-directory";
import { validateDeleteReasonInput } from "../../../../../modules/blog-content/domain/content-validation";
import { validateUpdateTemplateInput } from "../../../../../modules/blog-content/domain/template-policy";

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "templates",
  action: "configure" as const
};

/** `PATCH /api/v1/blog/templates/{id}` (Issue #542). */
export const PATCH = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Template id is required.");

    const bodyRead = await readJsonBody(request, "large");

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateUpdateTemplateInput(bodyRead.value);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Template update is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;
    return { id, input };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { id, input } = prepared;
    const correlationId = locals.correlationId;

    const updated = await updateTemplate(tx, tenantId, id, input);

    if (!updated) {
      return fail(404, "RESOURCE_NOT_FOUND", "Template not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.template.updated",
      resourceType: "blog_template",
      resourceId: id,
      severity: "info",
      message: `Blog template updated: ${updated.key}.`,
      correlationId
    });

    log("info", "blog-content.template.updated", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      templateId: id,
      key: updated.key
    });

    return ok(updated);
  }
});

/** `DELETE /api/v1/blog/templates/{id}` (Issue #542) — soft-delete. `reason` required, same convention as posts/pages/terms. */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Template id is required.");

    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateDeleteReasonInput(bodyRead.value);
    return { id, validation };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { id, validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "reason is required.",
        {},
        validation.errors
      );
    }

    const { reason } = validation.value;

    const existing = await fetchTemplateById(tx, tenantId, id);

    if (!existing) {
      return fail(404, "RESOURCE_NOT_FOUND", "Template not found.");
    }

    await softDeleteTemplate(
      tx,
      tenantId,
      auth.context.tenantUserId,
      id,
      reason
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.template.deleted",
      resourceType: "blog_template",
      resourceId: id,
      severity: "warning",
      message: "Blog template deleted.",
      attributes: { reason },
      correlationId
    });

    log("info", "blog-content.template.deleted", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      templateId: id
    });

    return ok({ id, deleted: true });
  }
});
