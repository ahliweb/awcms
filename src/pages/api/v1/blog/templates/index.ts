import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createTemplate,
  listTemplates
} from "../../../../../modules/blog-content/application/template-directory";
import { validateCreateTemplateInput } from "../../../../../modules/blog-content/domain/template-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "templates",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "templates",
  action: "configure" as const
};

/** `GET /api/v1/blog/templates` (Issue #542) — list this tenant's non-deleted presentation templates. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const templates = await listTemplates(tx, tenantId);

    return ok({ templates });
  }
});

/** `POST /api/v1/blog/templates` (Issue #542) — create a template. Not idempotent — a retry duplicating a create is caught by the `(tenant_id, key)` partial unique index. */
export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request, "large");

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateCreateTemplateInput(bodyRead.value);
    return { validation };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Template is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    let template;

    try {
      template = await tx.savepoint((sp) =>
        createTemplate(sp, tenantId, input)
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (message.includes("awcms_blog_templates_key_dedup")) {
        return fail(
          409,
          "KEY_CONFLICT",
          `A template already exists for key "${input.key}".`
        );
      }

      throw error;
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.template.created",
      resourceType: "blog_template",
      resourceId: template.id,
      severity: "info",
      message: `Blog template created: ${template.key}.`,
      correlationId
    });

    log("info", "blog-content.template.created", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      templateId: template.id,
      key: template.key
    });

    return ok(template);
  }
});
