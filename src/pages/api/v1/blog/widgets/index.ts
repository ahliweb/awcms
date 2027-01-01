import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createWidget,
  listWidgets
} from "../../../../../modules/blog-content/application/widget-directory";
import { validateCreateWidgetInput } from "../../../../../modules/blog-content/domain/widget-policy";
import { isWidgetPosition } from "../../../../../modules/blog-content/domain/widget-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "widgets",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "widgets",
  action: "configure" as const
};

/** `GET /api/v1/blog/widgets` (Issue #542) — list this tenant's non-deleted widgets, `?position=` optional filter. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  prepare: ({ url }) => {
    const positionParam = url.searchParams.get("position");

    if (positionParam !== null && !isWidgetPosition(positionParam)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "position must be one of header, sidebar, footer, content_before, content_after."
      );
    }
    return { positionParam };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const { positionParam } = prepared;

    const widgets = await listWidgets(tx, tenantId, {
      position: positionParam ?? undefined
    });

    return ok({ widgets });
  }
});

/** `POST /api/v1/blog/widgets` (Issue #542) — create a widget. Not idempotent. */
export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const validation = validateCreateWidgetInput(bodyRead.value);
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
        "Widget is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const widget = await createWidget(tx, tenantId, input);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.widget.created",
      resourceType: "blog_widget",
      resourceId: widget.id,
      severity: "info",
      message: `Blog widget created: ${widget.title}.`,
      correlationId
    });

    log("info", "blog-content.widget.created", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      widgetId: widget.id,
      position: widget.position
    });

    return ok(widget);
  }
});
