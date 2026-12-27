import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  buildSidebarEditorModel,
  fetchSidebarArrangement,
  resetSidebarArrangement,
  saveSidebarArrangement
} from "../../../../../modules/module-management/application/sidebar-menu-config";
import {
  validateSidebarArrangement,
  type SidebarArrangement,
  type SidebarValidationIssue
} from "../../../../../modules/module-management/domain/sidebar-menu";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";

/**
 * `/api/v1/tenant/navigation/sidebar` — read, replace or reset this tenant's
 * admin sidebar arrangement (Issue #260).
 *
 * The item SET is never in the request. A save carries only overrides keyed by
 * `entryKey`, and `applySidebarOverrides` resolves every one of them against
 * the code-derived default, ignoring anything that does not match. There is no
 * path from a request body to a new menu link.
 *
 * GET reuses the pre-existing `navigation.read`; the mutations need
 * `navigation.configure`, seeded by `sql/072`.
 */

/** The largest value of the integer column. */
const MAX_POSITION = 2 ** 31 - 1;

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Turns the body into an arrangement. Null when the two lists are not there. A
 * value of the wrong type goes into `issues`, and a field that is missing gets
 * its default (Issue #2430).
 */
function parseArrangement(
  value: unknown,
  issues: SidebarValidationIssue[]
): SidebarArrangement | null {
  if (!isRow(value)) return null;

  const { types, items } = value;

  if (!Array.isArray(types) || !Array.isArray(items)) return null;

  const wrong = (at: string, field: string, expected: string) =>
    issues.push({
      field: `${at}.${field}`,
      message: `${field} must be ${expected}.`
    });
  const row = (entry: unknown, at: string): Row => {
    if (isRow(entry)) return entry;
    issues.push({ field: at, message: `${at} must be an object.` });
    return {};
  };
  const text = (from: Row, at: string, field: string) => {
    const value = from[field] ?? null;
    if (value === null || typeof value === "string") return value;
    wrong(at, field, "a string or null");
    return null;
  };
  /** A key that is missing is refused by `validateSidebarArrangement`. */
  const key = (from: Row, at: string, field: string) => {
    const value = from[field] ?? "";
    if (typeof value === "string") return value;
    wrong(at, field, "a string");
    return "";
  };
  const position = (from: Row, at: string) => {
    const value = from.position === undefined ? 0 : from.position;
    if (Number.isInteger(value) && Math.abs(value as number) <= MAX_POSITION) {
      return value as number;
    }
    wrong(at, "position", `an integer up to ${MAX_POSITION}`);
    return 0;
  };
  const hidden = (from: Row, at: string) => {
    const value = from.hidden === undefined ? false : from.hidden;
    if (typeof value === "boolean") return value;
    wrong(at, "hidden", "a boolean");
    return false;
  };

  return {
    types: types.map((entry, index) => {
      const at = `types[${index}]`;
      const from = row(entry, at);

      return {
        typeKey: key(from, at, "typeKey"),
        labelOverride: text(from, at, "labelOverride"),
        position: position(from, at),
        hidden: hidden(from, at)
      };
    }),
    items: items.map((entry, index) => {
      const at = `items[${index}]`;
      const from = row(entry, at);

      return {
        entryKey: key(from, at, "entryKey"),
        typeKey: text(from, at, "typeKey"),
        position: position(from, at),
        labelOverride: text(from, at, "labelOverride"),
        hidden: hidden(from, at)
      };
    })
  };
}

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "module_management",
    activityCode: "navigation",
    action: "read"
  },
  handler: async ({ tx, tenantId }) =>
    ok(buildSidebarEditorModel(await fetchSidebarArrangement(tx, tenantId)))
});

export const PUT = defineTenantRoute<
  { arrangement: SidebarArrangement } | Response
>({
  workClass: "interactive",
  // Body parsing and validation happen BEFORE a connection is taken, so a
  // malformed payload costs no pool slot.
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const issues: SidebarValidationIssue[] = [];
    const arrangement = parseArrangement(bodyRead.value, issues);

    if (!arrangement) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Body must be an object with `types` and `items` arrays."
      );
    }

    if (issues.length === 0) {
      issues.push(...validateSidebarArrangement(arrangement));
    }

    if (issues.length > 0) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Sidebar arrangement is invalid.",
        {},
        issues
      );
    }

    return { arrangement };
  },
  authorize: {
    moduleKey: "module_management",
    activityCode: "navigation",
    action: "configure"
  },
  handler: async ({ tx, tenantId, auth, locals, prepared }) => {
    const { arrangement } = prepared as { arrangement: SidebarArrangement };

    await saveSidebarArrangement(tx, tenantId, arrangement);
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "module_management",
      action: "sidebar_arrangement_saved",
      resourceType: "sidebar_menu",
      resourceId: "sidebar",
      correlationId: locals.correlationId,
      message: `Saved sidebar arrangement (${arrangement.types.length} type override(s), ${arrangement.items.length} item override(s)).`,
      attributes: {
        typeCount: arrangement.types.length,
        itemCount: arrangement.items.length,
        hiddenItems: arrangement.items.filter((item) => item.hidden).length
      }
    });

    return ok(buildSidebarEditorModel(arrangement));
  }
});

export const DELETE = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "module_management",
    activityCode: "navigation",
    action: "configure"
  },
  handler: async ({ tx, tenantId, auth, locals }) => {
    await resetSidebarArrangement(tx, tenantId);
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "module_management",
      action: "sidebar_arrangement_reset",
      resourceType: "sidebar_menu",
      resourceId: "sidebar",
      correlationId: locals.correlationId,
      message: "Reset sidebar arrangement to the code default."
    });

    return ok(buildSidebarEditorModel({ types: [], items: [] }));
  }
});
