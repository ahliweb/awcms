/**
 * Topbar indicators declared by module descriptors (Issue #1782).
 *
 * `ModuleDescriptor.topbarIndicators` lets a module put a counted icon in the
 * admin topbar without touching the shell. This file holds the two pure halves:
 *
 *   - `validateTopbarIndicator` — the shape rules, run by
 *     `modules:compose:check` so a bad declaration fails the build instead of
 *     becoming a request to somewhere unexpected;
 *   - `composeTopbarIndicators` — which indicators THIS viewer is shown.
 *
 * ## Visibility is not authorization
 *
 * An indicator is drawn only for a holder of its `requiredPermission`, and a
 * declaration without one does not validate — there is no shape that draws for
 * everyone. That decides what is DRAWN. It decides nothing about what the
 * count endpoint answers: that endpoint authorizes its own caller (default-deny,
 * tenant context), exactly as every page behind a sidebar link guards itself.
 * The two halves are independent on purpose, so removing the icon never
 * protects an endpoint and an endpoint never relies on the icon being hidden.
 *
 * ## Same-origin by construction
 *
 * `href` is an admin path and `countPath` an `/api/v1/` path, both checked
 * against a closed character set. A scheme, `//host`, `..`, a backslash, a
 * query string or a fragment cannot pass, so the poller can only ever call the
 * application's own API. The poller re-checks the same rule in the browser.
 */
import type {
  ModuleDescriptor,
  ModuleLifecycleStatus,
  ModuleTopbarIndicator
} from "../../_shared/module-contract";
import { resolveSidebarLabel } from "./sidebar-menu";

export const TOPBAR_INDICATOR_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** `/admin` or `/admin/...`: lowercase path segments only. */
export const TOPBAR_INDICATOR_HREF_PATTERN =
  /^\/admin(?:\/[a-z0-9][a-z0-9_-]*)*$/;

/** `/api/v1/...`: lowercase path segments only, GET, no query string. */
export const TOPBAR_INDICATOR_COUNT_PATH_PATTERN =
  /^\/api\/v1(?:\/[a-z0-9][a-z0-9_-]*)+$/;

const MAX_LABEL_LENGTH = 120;

/** The permission keys a module declares: `<module>.<activity>.<action>`. */
export function declaredPermissionKeys(
  module: ModuleDescriptor
): ReadonlySet<string> {
  return new Set(
    (module.permissions ?? []).map(
      (permission) =>
        `${module.key}.${permission.activityCode}.${permission.action}`
    )
  );
}

/** Every reason one declaration is wrong, or an empty list when it is valid. */
export function validateTopbarIndicator(
  indicator: ModuleTopbarIndicator,
  module: ModuleDescriptor
): string[] {
  const errors: string[] = [];

  if (!TOPBAR_INDICATOR_KEY_PATTERN.test(indicator.key)) {
    errors.push(`key "${indicator.key}" is not lower_snake_case`);
  }

  if (!indicator.labelKey || indicator.labelKey.trim() === "") {
    errors.push("labelKey is empty");
  }

  if (
    indicator.label !== undefined &&
    (indicator.label.trim() === "" || indicator.label.length > MAX_LABEL_LENGTH)
  ) {
    errors.push(`label must be 1-${MAX_LABEL_LENGTH} characters`);
  }

  if (!TOPBAR_INDICATOR_HREF_PATTERN.test(indicator.href)) {
    errors.push(
      `href "${indicator.href}" is not an admin path (/admin or /admin/<segment>...)`
    );
  }

  if (!TOPBAR_INDICATOR_COUNT_PATH_PATTERN.test(indicator.countPath)) {
    errors.push(
      `countPath "${indicator.countPath}" is not a same-origin /api/v1/<segment>... path without a query string`
    );
  }

  if (
    typeof indicator.requiredPermission !== "string" ||
    indicator.requiredPermission === ""
  ) {
    errors.push(
      "requiredPermission is required: an indicator with none would be drawn for everyone"
    );
  } else if (
    !declaredPermissionKeys(module).has(indicator.requiredPermission)
  ) {
    errors.push(
      `requiredPermission "${indicator.requiredPermission}" is not a permission module "${module.key}" declares`
    );
  }

  if (
    indicator.order !== undefined &&
    (!Number.isInteger(indicator.order) || indicator.order < 0)
  ) {
    errors.push("order must be a non-negative integer");
  }

  return errors;
}

/** One indicator, resolved for drawing. */
export type ComposedTopbarIndicator = {
  /** Registry-unique identity (`<moduleKey>:<key>`). */
  id: string;
  moduleKey: string;
  /** Resolved English label (the shell translates it). */
  label: string;
  icon: string;
  href: string;
  countPath: string;
};

export type TopbarIndicatorComposeOptions = {
  grantedPermissionKeys: ReadonlySet<string>;
  /** Modules the tenant switched off. Absent means enabled, as for the sidebar. */
  tenantDisabledModuleKeys: ReadonlySet<string>;
};

/**
 * The indicators this viewer is shown: none from a globally `disabled` module
 * or a module the tenant switched off, and none whose `requiredPermission` the
 * viewer lacks (default-deny: an empty permission set draws nothing).
 *
 * An indicator that fails `validateTopbarIndicator` is dropped here too, so a
 * declaration the build gate missed (a deployment that composes its own
 * registry) still cannot put an unvalidated path in front of the poller.
 *
 * Order is total and stable: `order`, then module key, then indicator key.
 */
export function composeTopbarIndicators(
  modules: readonly ModuleDescriptor[],
  options: TopbarIndicatorComposeOptions
): ComposedTopbarIndicator[] {
  const disabled: ModuleLifecycleStatus = "disabled";
  const ranked: { order: number; composed: ComposedTopbarIndicator }[] = [];

  for (const module of modules) {
    if (
      module.status === disabled ||
      options.tenantDisabledModuleKeys.has(module.key)
    ) {
      continue;
    }

    for (const indicator of module.topbarIndicators ?? []) {
      if (
        validateTopbarIndicator(indicator, module).length > 0 ||
        !options.grantedPermissionKeys.has(indicator.requiredPermission)
      ) {
        continue;
      }

      ranked.push({
        order: indicator.order ?? 0,
        composed: {
          id: `${module.key}:${indicator.key}`,
          moduleKey: module.key,
          label: resolveSidebarLabel(indicator.labelKey, indicator.label),
          icon: indicator.icon ?? "bell",
          href: indicator.href,
          countPath: indicator.countPath
        }
      });
    }
  }

  return ranked
    .sort(
      (a, b) => a.order - b.order || a.composed.id.localeCompare(b.composed.id)
    )
    .map((entry) => entry.composed);
}
