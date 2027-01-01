import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchMenuById,
  fetchMenuItems,
  softDeleteMenu,
  syncMenuItems,
  updateMenu
} from "../../../../../modules/blog-content/application/menu-directory";
import { validateDeleteReasonInput } from "../../../../../modules/blog-content/domain/content-validation";
import {
  validateMenuItemsInput,
  type MenuItemInput
} from "../../../../../modules/blog-content/domain/menu-policy";

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "menus",
  action: "configure" as const
};

/** `PATCH /api/v1/blog/menus/{id}` (Issue #542). `name` and/or `items` (full replace) may be sent independently. */
export const PATCH = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Menu id is required.");

    const bodyRead = await readJsonBody<Record<string, unknown>>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = bodyRead.value;
    const record = body ?? {};

    if (
      record.name !== undefined &&
      (typeof record.name !== "string" || record.name.trim().length === 0)
    ) {
      return fail(400, "VALIDATION_ERROR", "name must be a non-empty string.");
    }

    let items: MenuItemInput[] | undefined;

    if (record.items !== undefined) {
      const itemsResult = validateMenuItemsInput(record.items);

      if (!itemsResult.valid) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "Menu items are invalid.",
          {},
          itemsResult.errors
        );
      }

      items = itemsResult.value;
    }

    const name =
      typeof record.name === "string" ? record.name.trim() : undefined;
    return { id, items, name };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { id, items, name } = prepared;
    const correlationId = locals.correlationId;

    const updated = await updateMenu(tx, tenantId, id, name);

    if (!updated) {
      return fail(404, "RESOURCE_NOT_FOUND", "Menu not found.");
    }

    // A write returns what it just stored (capped by `validateMenuItemsInput`,
    // so never truncated); a read returns the bounded page and says whether it
    // hit the bound. The distinction matters because this endpoint REPLACES the
    // item set: a client that read a truncated list and saved it back would
    // delete the items it was not shown.
    const currentItems = items
      ? {
          items: await syncMenuItems(tx, tenantId, id, items),
          truncated: false
        }
      : await fetchMenuItems(tx, tenantId, id);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.menu.updated",
      resourceType: "blog_menu",
      resourceId: id,
      severity: "info",
      message: `Blog menu updated: ${updated.key}.`,
      correlationId
    });

    log("info", "blog-content.menu.updated", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      menuId: id,
      key: updated.key
    });

    return ok({
      ...updated,
      items: currentItems.items,
      itemsTruncated: currentItems.truncated
    });
  }
});

/** `DELETE /api/v1/blog/menus/{id}` (Issue #542) — soft-delete. `reason` required, same convention as posts/pages/terms/templates. Menu items stay in place (no FK to worry about — RLS scopes them, and a soft-deleted menu's items are simply unreachable through the menu list). */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Menu id is required.");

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

    const existing = await fetchMenuById(tx, tenantId, id);

    if (!existing) {
      return fail(404, "RESOURCE_NOT_FOUND", "Menu not found.");
    }

    await softDeleteMenu(tx, tenantId, auth.context.tenantUserId, id, reason);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.menu.deleted",
      resourceType: "blog_menu",
      resourceId: id,
      severity: "warning",
      message: "Blog menu deleted.",
      attributes: { reason },
      correlationId
    });

    log("info", "blog-content.menu.deleted", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      menuId: id
    });

    return ok({ id, deleted: true });
  }
});
