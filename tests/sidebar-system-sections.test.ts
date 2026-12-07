/**
 * The platform ("System") menu in six fixed sections (Issue #1781).
 *
 * The platform modules declare `sectionLabelKey` + `sectionScope: "shared"` on
 * their own navigation entries, so every deployment shows the same six folds —
 * Tenant & organisation, Users & access, Logs & audit, Data & privacy,
 * Modules, menus & sync, Email — with System dashboard and My account above
 * them, and no product-specific code or path map behind a seam.
 *
 * Presentation only. The property the second block proves is the one that
 * matters: stripping the sections out of the registry model leaves exactly the
 * same visible paths for every permission set.
 *
 * Pure: the registry and the composer. No database.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import {
  PLATFORM_SECTION_ORDER,
  PLATFORM_SECTION_ACCESS,
  PLATFORM_SECTION_AUDIT,
  PLATFORM_SECTION_DATA,
  PLATFORM_SECTION_EMAIL,
  PLATFORM_SECTION_PLATFORM,
  PLATFORM_SECTION_TENANT
} from "../src/modules/_shared/platform-sidebar-sections";
import {
  buildDefaultSidebarModel,
  composeSidebarSections,
  CORE_MODULE_KEY,
  resolveSidebarLabel,
  SIDEBAR_SHARED_SECTION_LABELS,
  type ComposedType,
  type SidebarDefaultEntry
} from "../src/modules/module-management/domain/sidebar-menu";

const registry = buildDefaultSidebarModel(listModules());

const allPermissions = [
  ...new Set(
    registry.flatMap((entry) => [
      ...(entry.requiredPermission ? [entry.requiredPermission] : []),
      ...(entry.requiredAnyPermission ?? [])
    ])
  )
].sort();

const owner = {
  grantedPermissionKeys: new Set(allPermissions),
  tenantDisabledModuleKeys: new Set<string>()
};

function system(sections: readonly ComposedType[]): ComposedType {
  const found = sections.find((section) => section.typeKey === "system");

  if (!found) {
    throw new Error("no system menu type was composed");
  }

  return found;
}

const PLATFORM_HEADINGS = PLATFORM_SECTION_ORDER.map(
  (key) => SIDEBAR_SHARED_SECTION_LABELS[key] ?? ""
);

describe("the System menu has six fixed sections", () => {
  test("six headings, in the documented order", () => {
    expect(PLATFORM_HEADINGS).toEqual([
      "Tenant & organisation",
      "Users & access",
      "Logs & audit",
      "Data & privacy",
      "Modules, menus & sync",
      "Email"
    ]);
  });

  test("on a fresh install, the owner sees core first, then the six sections in order, in one menu type", () => {
    const groups = system(composeSidebarSections(registry, owner)).groups;

    expect(groups[0]?.moduleKey).toBe(CORE_MODULE_KEY);
    expect(groups[0]?.entries.map((entry) => entry.path)).toEqual([
      "/admin",
      "/admin/account"
    ]);
    expect(groups[0]?.isSection).toBe(false);
    expect(
      groups
        .slice(1, 7)
        .map((group) => [group.isSection, group.moduleLabel] as const)
    ).toEqual(PLATFORM_HEADINGS.map((heading) => [true, heading] as const));
  });

  test("each section gathers entries of SEVERAL modules", () => {
    const groups = system(composeSidebarSections(registry, owner)).groups;
    const modulesIn = (heading: string) =>
      new Set(
        registry
          .filter(
            (entry) =>
              entry.sectionLabelKey &&
              SIDEBAR_SHARED_SECTION_LABELS[entry.sectionLabelKey] === heading
          )
          .map((entry) => entry.moduleKey)
      );

    expect(modulesIn("Users & access").size).toBeGreaterThan(1);
    expect(modulesIn("Logs & audit").size).toBeGreaterThan(1);
    expect(modulesIn("Data & privacy").size).toBeGreaterThan(1);
    expect(modulesIn("Modules, menus & sync").size).toBeGreaterThan(1);
    // One group per heading — not one per module.
    expect(groups.filter((group) => group.isSection)).toHaveLength(6);
  });

  test("the entries land under the section named by the issue", () => {
    const pathsOf = (key: string) =>
      registry
        .filter((entry) => entry.sectionLabelKey === key)
        .map((entry) => entry.path)
        .sort();

    expect(pathsOf(PLATFORM_SECTION_TENANT)).toEqual([
      "/admin/idn-regions",
      "/admin/offices",
      "/admin/tenant/domains",
      "/admin/tenants"
    ]);
    expect(pathsOf(PLATFORM_SECTION_AUDIT)).toEqual([
      "/admin/audit-trail",
      "/admin/domain-events",
      "/admin/reporting"
    ]);
    expect(pathsOf(PLATFORM_SECTION_DATA)).toEqual([
      "/admin/data-lifecycle",
      "/admin/form-drafts",
      "/admin/subject-requests"
    ]);
    expect(pathsOf(PLATFORM_SECTION_PLATFORM)).toEqual([
      "/admin/approvals",
      "/admin/modules",
      "/admin/sidebar-menu",
      "/admin/sync"
    ]);
    expect(pathsOf(PLATFORM_SECTION_EMAIL)).toEqual([
      "/admin/email-queue",
      "/admin/email-senders",
      "/admin/email-suppression",
      "/admin/email-templates",
      "/admin/email-webhooks"
    ]);
    expect(pathsOf(PLATFORM_SECTION_ACCESS)).toContain("/admin/users");
    expect(pathsOf(PLATFORM_SECTION_ACCESS)).toContain("/admin/profiles");
    expect(pathsOf(PLATFORM_SECTION_ACCESS)).toContain("/admin/roles");
  });

  test("every entry of a platform module is in a section, so none is left behind as a stray block", () => {
    const strays = registry.filter(
      (entry) =>
        entry.sectionScope === "shared" &&
        !PLATFORM_SECTION_ORDER.includes(entry.sectionLabelKey ?? "")
    );
    const platformModules = new Set(
      registry
        .filter((entry) => entry.sectionScope === "shared")
        .map((entry) => entry.moduleKey)
    );
    const unsectioned = registry.filter(
      (entry) =>
        platformModules.has(entry.moduleKey) && entry.sectionScope !== "shared"
    );

    expect(strays).toEqual([]);
    expect(unsectioned.map((entry) => entry.path)).toEqual([]);
    expect(platformModules.size).toBeGreaterThanOrEqual(14);
  });

  test("every shared section declared by a module is one of the six (a typo would silently make a seventh)", () => {
    for (const entry of registry) {
      if (entry.sectionScope === "shared") {
        expect(PLATFORM_SECTION_ORDER).toContain(entry.sectionLabelKey ?? "");
      }
    }
  });

  test("the platform modules all sit in the System menu type", () => {
    for (const entry of registry) {
      if (entry.sectionScope === "shared") {
        expect(entry.typeKey, entry.path).toBe("system");
      }
    }
  });

  test("a deployment whose owner lacks a section's permissions loses that fold, not the order of the rest", () => {
    const withoutEmail = {
      grantedPermissionKeys: new Set(
        allPermissions.filter((key) => !key.startsWith("email."))
      ),
      tenantDisabledModuleKeys: new Set<string>()
    };
    const labels = system(
      composeSidebarSections(registry, withoutEmail)
    ).groups.flatMap((group) => (group.isSection ? [group.moduleLabel] : []));

    expect(labels).toEqual(PLATFORM_HEADINGS.slice(0, 5));
  });
});

describe("labels are unique on one rail", () => {
  test("no two entries of the registry share a rendered label", () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];

    for (const entry of registry) {
      const label = resolveSidebarLabel(entry.labelKey, entry.label);
      const previous = seen.get(label);

      if (previous !== undefined && previous !== entry.path) {
        clashes.push(`${label}: ${previous} / ${entry.path}`);
      }

      seen.set(label, entry.path);
    }

    expect(clashes).toEqual([]);
  });

  test("the platform entry that would clash with a product's is qualified", () => {
    const label = (path: string) => {
      const entry = registry.find((item) => item.path === path);

      return resolveSidebarLabel(entry?.labelKey ?? "", entry?.label);
    };

    expect(label("/admin")).toBe("System dashboard");
    expect(label("/admin/subject-requests")).toBe(
      "Subject requests (platform)"
    );
    expect(label("/admin/account")).toBe("My account");
  });
});

describe("grouping into the six sections changes no permission outcome", () => {
  /** The same registry model with the sections removed (types kept). */
  const stripped: SidebarDefaultEntry[] = registry.map(
    ({ sectionLabelKey: _a, sectionLabel: _b, sectionScope: _c, ...rest }) =>
      rest
  );
  const sets: Set<string>[] = [
    new Set(),
    new Set(allPermissions),
    ...allPermissions.map((key) => new Set([key])),
    new Set(allPermissions.filter((key) => key.startsWith("identity_access."))),
    new Set(allPermissions.filter((key) => key.startsWith("email.")))
  ];
  const flat = (sections: readonly ComposedType[]) =>
    sections
      .flatMap((section) => section.groups)
      .flatMap((group) => group.entries.map((entry) => entry.path))
      .sort();

  test("the fixture is not vacuous", () => {
    expect(allPermissions.length).toBeGreaterThan(30);
    expect(
      flat(composeSidebarSections(registry, owner)).length
    ).toBeGreaterThan(40);
  });

  test("for every permission set (and with modules switched off) the visible paths are identical", () => {
    const switchedOff = new Set(["email", "logging", "tenant_admin"]);

    for (const granted of sets) {
      for (const tenantDisabledModuleKeys of [new Set<string>(), switchedOff]) {
        const options = {
          grantedPermissionKeys: granted,
          tenantDisabledModuleKeys
        };

        expect(flat(composeSidebarSections(registry, options))).toEqual(
          flat(composeSidebarSections(stripped, options))
        );
      }
    }
  });

  test("an entry is visible exactly when its own permission rule says so", () => {
    for (const key of allPermissions) {
      const options = {
        grantedPermissionKeys: new Set([key]),
        tenantDisabledModuleKeys: new Set<string>()
      };
      const visible = new Set(flat(composeSidebarSections(registry, options)));

      for (const entry of registry) {
        const allowed =
          !entry.requiredPermission ||
          entry.requiredPermission === key ||
          (entry.requiredAnyPermission ?? []).includes(key);

        expect(visible.has(entry.path), `${key} / ${entry.path}`).toBe(allowed);
      }
    }
  });
});
