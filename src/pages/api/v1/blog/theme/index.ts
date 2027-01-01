import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchBlogThemeSettings,
  upsertBlogThemeSettings
} from "../../../../../modules/blog-content/application/theme-settings-directory";
import { validateUpdateThemeSettingsInput } from "../../../../../modules/blog-content/domain/theme-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "theme",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "theme",
  action: "configure" as const
};

/** `GET /api/v1/blog/theme` (Issue #542) — this tenant's blog theme mode, falling back to `awcms_tenants.default_theme` when no override row exists (`isOverride: false`). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const settings = await fetchBlogThemeSettings(tx, tenantId);

    return ok(settings);
  }
});

/** `PATCH /api/v1/blog/theme` (Issue #542) — set (or overwrite) this tenant's blog theme override. Upsert, no `id` param — one row per tenant. */
export const PATCH = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request, "large");

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateUpdateThemeSettingsInput(bodyRead.value);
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
        "Theme settings are invalid.",
        {},
        validation.errors
      );
    }

    const { mode } = validation.value;

    const settings = await upsertBlogThemeSettings(tx, tenantId, mode);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.theme.updated",
      resourceType: "blog_theme_settings",
      severity: "info",
      message: `Blog theme mode set to "${mode}".`,
      correlationId
    });

    log("info", "blog-content.theme.updated", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      mode
    });

    return ok(settings);
  }
});
