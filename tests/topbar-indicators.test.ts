/**
 * Topbar indicators declared by module descriptors (Issue #1782).
 *
 * Two properties carry the contract, and the tests are written around them:
 *
 *   1. DEFAULT-DENY VISIBILITY. An indicator is drawn only for a holder of its
 *      `requiredPermission` (and only while its module is on). An empty
 *      permission set draws nothing, and a declaration with no permission does
 *      not validate — there is no shape that draws for everyone.
 *   2. SAME-ORIGIN BY CONSTRUCTION. `href` and `countPath` pass a closed
 *      pattern, so a declaration can never aim the poller at another origin or
 *      another API surface.
 *
 * No base module declares an indicator today, so the contract is exercised with
 * synthetic descriptors, and the real registry is held to the same rules so the
 * first real consumer is checked from day one.
 *
 * Pure: the registry and the composer. No database.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import type {
  ModuleDescriptor,
  ModuleTopbarIndicator
} from "../src/modules/_shared/module-contract";
import { ADMIN_ICON_PATHS } from "../src/lib/ui/admin-icons";
import {
  formatModuleCompositionIssue,
  validateComposedModuleRegistry
} from "../src/modules/module-management/domain/module-composition";
import {
  composeTopbarIndicators,
  validateTopbarIndicator
} from "../src/modules/module-management/domain/topbar-indicators";

const PERMISSION = "inbox.messages.read";

function indicator(
  overrides: Partial<ModuleTopbarIndicator> = {}
): ModuleTopbarIndicator {
  return {
    key: "unread",
    labelKey: "admin.topbar.unread",
    label: "Unread messages",
    icon: "bell",
    href: "/admin/inbox",
    countPath: "/api/v1/inbox/unread-count",
    requiredPermission: PERMISSION,
    ...overrides
  };
}

function module(
  indicators: ModuleTopbarIndicator[],
  overrides: Partial<ModuleDescriptor> = {}
): ModuleDescriptor {
  return {
    key: "inbox",
    name: "Inbox",
    version: "1.0.0",
    status: "active",
    description: "Inbox.",
    dependencies: [],
    permissions: [
      { activityCode: "messages", action: "read", description: "Read." }
    ],
    topbarIndicators: indicators,
    ...overrides
  };
}

const noneOff = new Set<string>();

describe("validateTopbarIndicator", () => {
  test("a well-formed declaration is valid", () => {
    expect(validateTopbarIndicator(indicator(), module([indicator()]))).toEqual(
      []
    );
  });

  test("a missing or empty requiredPermission is refused: no shape draws for everyone", () => {
    for (const requiredPermission of ["", undefined as unknown as string]) {
      const bad = indicator({ requiredPermission });

      expect(validateTopbarIndicator(bad, module([bad])).join(" ")).toMatch(
        /requiredPermission is required/
      );
    }
  });

  test("the permission must be one the declaring module declares", () => {
    const bad = indicator({ requiredPermission: "other.thing.read" });

    expect(validateTopbarIndicator(bad, module([bad])).join(" ")).toMatch(
      /not a permission module "inbox" declares/
    );
  });

  test("href must be an admin path", () => {
    for (const href of [
      "https://evil.example/admin",
      "//evil.example/admin",
      "/api/v1/x",
      "/admin/../api/v1/x",
      "/admin/inbox?x=1",
      "/admin/inbox#top",
      "/admin\\inbox",
      "/Admin/inbox",
      "admin/inbox",
      "",
      "javascript:alert(1)"
    ]) {
      const bad = indicator({ href });

      expect(
        validateTopbarIndicator(bad, module([bad])).join(" "),
        href
      ).toMatch(/href/);
    }

    for (const href of [
      "/admin",
      "/admin/inbox",
      "/admin/inbox/unread-queue"
    ]) {
      const ok = indicator({ href });

      expect(validateTopbarIndicator(ok, module([ok])), href).toEqual([]);
    }
  });

  test("countPath must be a same-origin /api/v1 path without a query string", () => {
    for (const countPath of [
      "https://evil.example/api/v1/x",
      "//evil.example/api/v1/x",
      "/api/v2/x",
      "/api/v1",
      "/api/v1/",
      "/api/v1/x?count=1",
      "/api/v1/x#y",
      "/api/v1/../admin",
      "/api/v1/x//y",
      "/admin/x",
      "/api/v1/X",
      ""
    ]) {
      const bad = indicator({ countPath });

      expect(
        validateTopbarIndicator(bad, module([bad])).join(" "),
        countPath
      ).toMatch(/countPath/);
    }
  });

  test("key, label and order shapes", () => {
    const bad = indicator({ key: "Bad Key", label: " ", order: -1 });
    const text = validateTopbarIndicator(bad, module([bad])).join(" | ");

    expect(text).toMatch(/lower_snake_case/);
    expect(text).toMatch(/label must be/);
    expect(text).toMatch(/order must be/);
  });
});

describe("composeTopbarIndicators", () => {
  const registry = [
    module([
      indicator({ key: "b", order: 2, label: "Second" }),
      indicator({ key: "a", order: 1, label: "First" })
    ])
  ];
  const holds = (...keys: string[]) => ({
    grantedPermissionKeys: new Set(keys),
    tenantDisabledModuleKeys: noneOff
  });

  test("an empty permission set draws nothing (default-deny)", () => {
    expect(composeTopbarIndicators(registry, holds())).toEqual([]);
  });

  test("a permission that is not the indicator's draws nothing", () => {
    expect(
      composeTopbarIndicators(registry, holds("inbox.messages.write"))
    ).toEqual([]);
  });

  test("a holder sees every indicator of that permission, ordered by `order`", () => {
    const composed = composeTopbarIndicators(registry, holds(PERMISSION));

    expect(composed.map((entry) => entry.id)).toEqual(["inbox:a", "inbox:b"]);
    expect(composed[0]).toEqual({
      id: "inbox:a",
      moduleKey: "inbox",
      label: "First",
      icon: "bell",
      href: "/admin/inbox",
      countPath: "/api/v1/inbox/unread-count"
    });
  });

  test("a module the tenant switched off, or that is globally disabled, draws nothing", () => {
    expect(
      composeTopbarIndicators(registry, {
        grantedPermissionKeys: new Set([PERMISSION]),
        tenantDisabledModuleKeys: new Set(["inbox"])
      })
    ).toEqual([]);
    expect(
      composeTopbarIndicators(
        [module([indicator()], { status: "disabled" })],
        holds(PERMISSION)
      )
    ).toEqual([]);
  });

  test("a declaration that does not validate is dropped even for a holder", () => {
    const bad = module([indicator({ countPath: "https://evil.example/x" })]);

    expect(composeTopbarIndicators([bad], holds(PERMISSION))).toEqual([]);
  });

  test("the icon defaults to the bell", () => {
    const noIcon = indicator({ icon: undefined });
    const [composed] = composeTopbarIndicators(
      [module([noIcon])],
      holds(PERMISSION)
    );

    expect(composed?.icon).toBe("bell");
  });

  test("the visible set depends on permissions alone: it grows only with a held key", () => {
    const two = [
      module([indicator({ key: "x" })]),
      module([indicator({ key: "y", requiredPermission: "crm.leads.read" })], {
        key: "crm",
        permissions: [
          { activityCode: "leads", action: "read", description: "Read." }
        ]
      })
    ];
    const ids = (...keys: string[]) =>
      composeTopbarIndicators(two, holds(...keys)).map((entry) => entry.id);

    expect(ids()).toEqual([]);
    expect(ids(PERMISSION)).toEqual(["inbox:x"]);
    expect(ids("crm.leads.read")).toEqual(["crm:y"]);
    expect(ids(PERMISSION, "crm.leads.read")).toEqual(["crm:y", "inbox:x"]);
  });
});

describe("module composition gate", () => {
  test("a bad declaration is a composition issue naming the module and indicator", () => {
    const issues = validateComposedModuleRegistry([
      module([indicator({ href: "https://evil.example" })])
    ]);
    const found = issues.find(
      (issue) => issue.type === "invalid_topbar_indicator"
    );

    expect(found).toBeDefined();
    expect(formatModuleCompositionIssue(found!)).toMatch(
      /Module "inbox" declares an invalid topbar indicator "unread".*href/
    );
  });

  test("two indicators with one identity are refused", () => {
    const issues = validateComposedModuleRegistry([
      module([indicator(), indicator()])
    ]);

    expect(
      issues.some(
        (issue) =>
          issue.type === "invalid_topbar_indicator" &&
          issue.errors.some((error) => /more than once/.test(error))
      )
    ).toBe(true);
  });

  test("a valid declaration raises no issue", () => {
    expect(
      validateComposedModuleRegistry([module([indicator()])]).filter(
        (issue) => issue.type === "invalid_topbar_indicator"
      )
    ).toEqual([]);
  });
});

describe("the real registry", () => {
  const declared = listModules().flatMap((entry) =>
    (entry.topbarIndicators ?? []).map((item) => ({ entry, item }))
  );

  test("raises no topbar indicator issue (vacuous today: no base module declares one)", () => {
    expect(
      validateComposedModuleRegistry(listModules()).filter(
        (issue) => issue.type === "invalid_topbar_indicator"
      )
    ).toEqual([]);
  });

  test("every declared indicator names a known icon and an endpoint the OpenAPI document has as a GET", async () => {
    const spec = await Bun.file("openapi/awcms-public-api.openapi.yaml").text();

    for (const { item } of declared) {
      expect(Object.keys(ADMIN_ICON_PATHS)).toContain(item.icon ?? "bell");

      const start = spec.indexOf(`\n  ${item.countPath}:\n`);

      expect(start, `${item.countPath} is not documented`).toBeGreaterThan(-1);

      const rest = spec.slice(start + 1);
      const next = rest.slice(1).search(/\n {2}\/\S+:\n/);
      const block = next === -1 ? rest : rest.slice(0, next + 1);

      expect(block, `${item.countPath} has no GET`).toMatch(/\n {4}get:\n/);
    }
  });
});
