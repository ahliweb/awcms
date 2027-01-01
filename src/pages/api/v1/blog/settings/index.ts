import { enqueueModuleContentPurge } from "../../../../../lib/edge-cache/content-purge";

import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchBlogSettings,
  upsertBlogSettings
} from "../../../../../modules/blog-content/application/blog-settings-directory";
import { validateUpdateBlogSettingsInput } from "../../../../../modules/blog-content/domain/blog-settings-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "settings",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "settings",
  action: "configure" as const
};

/** `GET /api/v1/blog/settings` (Issue #543) — this tenant's blog settings, falling back to schema/domain defaults when never configured. Permission `blog_content.settings.read` was seeded by migration 027 (Issue #537) but had no route consuming it until now. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const settings = await fetchBlogSettings(tx, tenantId);

    return ok(settings);
  }
});

/** `PATCH /api/v1/blog/settings` (Issue #543) — partial-update upsert, no `id` param (one row per tenant, same convention `PATCH /api/v1/blog/theme` uses). Publishes `blog-content.settings.updated`, closing the gap the Issue #541 AsyncAPI channel left reserved-but-producer-less. */
export const PATCH = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateUpdateBlogSettingsInput(bodyRead.value);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Blog settings are invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;
    return { input };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { input } = prepared;
    const correlationId = locals.correlationId;

    const settings = await upsertBlogSettings(tx, tenantId, input);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.settings.updated",
      resourceType: "blog_settings",
      severity: "info",
      message: "Blog settings updated.",
      correlationId
    });

    log("info", "blog-content.settings.updated", {
      correlationId,
      tenantId,
      moduleKey: "blog_content"
    });

    // ADR-0042 §Rule 21 (Issue #628) — `rssEnabled`/`sitemapEnabled` decide
    // whether `feed.xml` and `sitemap-blog.xml` answer AT ALL, and both are the
    // `blog-discovery` surface. Turning one off while the edge keeps serving it
    // is the decision not having taken effect.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      "blog_content",
      "blog.settings.updated"
    );

    return ok(settings);
  }
});
