/**
 * Sidebar sections declared by module descriptors (Issue #1779).
 *
 * `ModuleNavigationEntry.sectionLabelKey` / `sectionLabel` / `sectionScope`
 * group a module's entries into labelled folds. The contract is PRESENTATION
 * ONLY, and the property that matters is the one this file leads with: for any
 * permission set, grouping never adds, drops or moves a link out of the set of
 * visible paths. A section that quietly hid or revealed a link would be an
 * authorization defect wearing a layout change.
 *
 * Pure: the registry and the composer. No database.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import type { ModuleDescriptor } from "../src/modules/_shared/module-contract";
import {
  buildDefaultSidebarModel,
  composeSidebarSections,
  CORE_MODULE_KEY,
  resolveSidebarSectionLabel,
  type ComposedType,
  type SidebarDefaultEntry
} from "../src/modules/module-management/domain/sidebar-menu";

function visiblePaths(sections: readonly ComposedType[]): string[] {
  return sections
    .flatMap((section) => section.groups)
    .flatMap((group) => group.entries.map((entry) => entry.path))
    .sort();
}

/** Every distinct permission the registry's entries ask for. */
function allPermissions(entries: readonly SidebarDefaultEntry[]): string[] {
  return [
    ...new Set(
      entries.flatMap((entry) => [
        ...(entry.requiredPermission ? [entry.requiredPermission] : []),
        ...(entry.requiredAnyPermission ?? [])
      ])
    )
  ].sort();
}

/** The registry model with a section assigned to every entry, three ways. */
function withSections(
  entries: readonly SidebarDefaultEntry[],
  mode: "per-module" | "shared" | "mixed"
): SidebarDefaultEntry[] {
  return entries.map((entry, index) => {
    if (mode === "per-module") {
      return { ...entry, sectionLabelKey: `section_${index % 3}` };
    }

    if (mode === "shared") {
      return {
        ...entry,
        sectionLabelKey: `shared_${index % 4}`,
        sectionScope: "shared" as const
      };
    }

    return index % 2 === 0
      ? {
          ...entry,
          sectionLabelKey: `shared_${index % 4}`,
          sectionScope: "shared" as const
        }
      : entry;
  });
}

const registry = buildDefaultSidebarModel(listModules());

describe("grouping into sections never changes which links are visible", () => {
  const permissions = allPermissions(registry);
  const permissionSets: { name: string; granted: Set<string> }[] = [
    { name: "none", granted: new Set() },
    { name: "all", granted: new Set(permissions) },
    ...permissions.slice(0, 25).map((key) => ({
      name: `only ${key}`,
      granted: new Set([key])
    })),
    {
      name: "odd half",
      granted: new Set(permissions.filter((_, index) => index % 2 === 1))
    }
  ];
  const tenantOptions = [
    new Set<string>(),
    new Set(
      listModules()
        .filter((_, index) => index % 3 === 0)
        .map((module) => module.key)
    )
  ];

  test("the fixture is not vacuous", () => {
    expect(registry.length).toBeGreaterThan(20);
    expect(permissions.length).toBeGreaterThan(10);
    expect(
      visiblePaths(
        composeSidebarSections(registry, {
          grantedPermissionKeys: new Set(permissions),
          tenantDisabledModuleKeys: new Set()
        })
      ).length
    ).toBeGreaterThan(20);
  });

  for (const mode of ["per-module", "shared", "mixed"] as const) {
    test(`${mode} sections: visible paths are identical for every permission set`, () => {
      const grouped = withSections(registry, mode);

      for (const set of permissionSets) {
        for (const tenantDisabledModuleKeys of tenantOptions) {
          const options = {
            grantedPermissionKeys: set.granted,
            tenantDisabledModuleKeys
          };

          expect(
            visiblePaths(composeSidebarSections(grouped, options)),
            `${mode} / ${set.name}`
          ).toEqual(visiblePaths(composeSidebarSections(registry, options)));
        }
      }
    });
  }
});

function entry(
  overrides: Partial<SidebarDefaultEntry> & { path: string }
): SidebarDefaultEntry {
  return {
    moduleKey: "alpha",
    moduleName: "Alpha",
    typeKey: "system",
    labelKey: `label:${overrides.path}`,
    order: 0,
    ...overrides
  };
}

const open = {
  grantedPermissionKeys: new Set<string>(),
  tenantDisabledModuleKeys: new Set<string>()
};

describe("composeSidebarSections with sections", () => {
  test("a module that declares no section renders exactly as before", () => {
    const [section] = composeSidebarSections(
      [
        entry({ path: "/admin/a", order: 1 }),
        entry({ path: "/admin/b", order: 2 })
      ],
      open
    );

    expect(section?.groups).toEqual([
      {
        moduleKey: "alpha",
        moduleLabel: "Alpha",
        isSection: false,
        sectionKey: null,
        entries: [
          {
            path: "/admin/a",
            label: "label:/admin/a",
            icon: undefined,
            isCurrent: false,
            badgeCount: undefined
          },
          {
            path: "/admin/b",
            label: "label:/admin/b",
            icon: undefined,
            isCurrent: false,
            badgeCount: undefined
          }
        ]
      }
    ]);
  });

  test("entries of one module naming one section form one fold, labelled by the section", () => {
    const [section] = composeSidebarSections(
      [
        entry({
          path: "/admin/a",
          order: 1,
          sectionLabelKey: "k",
          sectionLabel: "People"
        }),
        entry({
          path: "/admin/b",
          order: 2,
          sectionLabelKey: "k",
          sectionLabel: "People"
        }),
        entry({ path: "/admin/c", order: 3 })
      ],
      open
    );

    expect(section?.groups.map((g) => [g.isSection, g.moduleLabel])).toEqual([
      [true, "People"],
      [false, "Alpha"]
    ]);
    expect(section?.groups[0]?.entries.map((e) => e.path)).toEqual([
      "/admin/a",
      "/admin/b"
    ]);
  });

  test("the same section name in two modules stays two folds unless it is shared", () => {
    const entries = [
      entry({ path: "/admin/a", sectionLabelKey: "k" }),
      entry({ path: "/admin/b", moduleKey: "beta", sectionLabelKey: "k" })
    ];

    expect(composeSidebarSections(entries, open)[0]?.groups).toHaveLength(2);

    const shared = entries.map((e) => ({
      ...e,
      sectionScope: "shared" as const
    }));
    const [section] = composeSidebarSections(shared, open);

    expect(section?.groups).toHaveLength(1);
    expect(section?.groups[0]?.entries.map((e) => e.path)).toEqual([
      "/admin/a",
      "/admin/b"
    ]);
  });

  test("a section fold carries a stable key for the sidebar tools (shared: the key; per module: module:key)", () => {
    const [section] = composeSidebarSections(
      [
        entry({ path: "/admin/a", sectionLabelKey: "k" }),
        entry({
          path: "/admin/b",
          moduleKey: "beta",
          sectionLabelKey: "s",
          sectionScope: "shared"
        }),
        entry({ path: "/admin/c", moduleKey: "gamma" })
      ],
      open
    );
    const keys = section?.groups.map((group) => group.sectionKey);

    expect(keys).toContain("alpha:k");
    expect(keys).toContain("s");
    expect(keys).toContain(null);
  });

  test("a section key can never be mistaken for a module key", () => {
    const [section] = composeSidebarSections(
      [
        entry({ path: "/admin/a", moduleKey: "k", moduleName: "K module" }),
        entry({
          path: "/admin/b",
          moduleKey: "other",
          sectionLabelKey: "k",
          sectionScope: "shared"
        })
      ],
      open
    );

    expect(section?.groups).toHaveLength(2);
  });

  test("a fold whose entries are all filtered out is dropped, not left as a bare heading", () => {
    const sections = composeSidebarSections(
      [
        entry({
          path: "/admin/a",
          sectionLabelKey: "k",
          requiredPermission: "x.y.read"
        })
      ],
      open
    );

    expect(sections).toEqual([]);
  });

  test("folds sort by their earliest entry, ties broken deterministically", () => {
    const entries = [
      entry({ path: "/admin/z", order: 5, sectionLabelKey: "zz" }),
      entry({ path: "/admin/a", order: 5, sectionLabelKey: "aa" }),
      entry({ path: "/admin/m", order: 1, sectionLabelKey: "mm" })
    ];
    const order = (list: SidebarDefaultEntry[]) =>
      composeSidebarSections(list, open)[0]?.groups.map((g) => g.moduleLabel);

    expect(order(entries)).toEqual(["mm", "aa", "zz"]);
    expect(order([...entries].reverse())).toEqual(["mm", "aa", "zz"]);
  });

  test("the core group still renders without a label", () => {
    const [section] = composeSidebarSections(
      [
        entry({
          path: "/admin",
          moduleKey: CORE_MODULE_KEY,
          moduleName: "General"
        })
      ],
      open
    );

    expect(section?.groups[0]?.moduleLabel).toBeNull();
    expect(section?.groups[0]?.isSection).toBe(false);
  });
});

describe("section labels", () => {
  test("resolve: central table, then the descriptor's own text, then the key", () => {
    expect(resolveSidebarSectionLabel("Plain key")).toBe("Plain key");
    expect(resolveSidebarSectionLabel("some.key", "Declared text")).toBe(
      "Declared text"
    );
  });
});

describe("buildDefaultSidebarModel carries the section fields", () => {
  test("a descriptor's declaration reaches the default entry; absence stays absent", () => {
    const descriptor = {
      key: "demo",
      name: "Demo",
      status: "active",
      navigation: [
        {
          labelKey: "demo.a",
          path: "/admin/demo-a",
          sectionLabelKey: "demo.section",
          sectionLabel: "Demo section",
          sectionScope: "shared"
        },
        { labelKey: "demo.b", path: "/admin/demo-b" }
      ]
    } as unknown as ModuleDescriptor;
    const entries = buildDefaultSidebarModel([descriptor]).filter(
      (e) => e.moduleKey === "demo"
    );

    expect(entries[0]).toMatchObject({
      sectionLabelKey: "demo.section",
      sectionLabel: "Demo section",
      sectionScope: "shared"
    });
    expect("sectionLabelKey" in (entries[1] ?? {})).toBe(false);
    expect("sectionScope" in (entries[1] ?? {})).toBe(false);
  });
});

describe("the shell renders one fold per section without product code", () => {
  test("AdminLayout delegates to AdminSidebarGroup, which draws a section as a details fold", async () => {
    const layout = await Bun.file("src/layouts/AdminLayout.astro").text();
    const group = await Bun.file(
      "src/components/admin/AdminSidebarGroup.astro"
    ).text();

    expect(layout).toContain("<AdminSidebarGroup");
    expect(group).toContain('"details"');
    expect(group).toContain("admin-sidebar-subgroup");
    expect(group).toContain("<summary");
    // No product name in the shell.
    expect(layout + group).not.toMatch(/sikesra/i);
  });
});
