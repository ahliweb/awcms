import { describe, expect, test } from "bun:test";

import {
  TABLE_OWNERS,
  TABLE_OWNERSHIP_REGISTRY
} from "../scripts/lib/table-ownership-registry";
import {
  CASCADE_EXCEPTIONS,
  CROSS_OWNER_FK_PAIRS,
  classifyFk,
  findCatalogueProblems,
  fkKey,
  type CatalogueFk,
  type CatalogueInput
} from "../scripts/lib/tenant-fk-catalogue";
import {
  INFRASTRUCTURE_OWNER,
  TOOLING_OWNER
} from "../scripts/table-write-ownership-check";
import { listModules } from "../src/modules";

const moduleKeys = new Set(listModules().map((module) => module.key));
const nonModuleOwners = new Set([INFRASTRUCTURE_OWNER, TOOLING_OWNER]);

function fk(partial: Partial<CatalogueFk>): CatalogueFk {
  return {
    name: "fk",
    child: "awcms_a",
    parent: "awcms_b",
    cols: ["tenant_id", "b_id"],
    refCols: ["tenant_id", "id"],
    deleteAction: "a",
    childTenantScoped: true,
    parentTenantScoped: true,
    ...partial
  };
}

/** A tiny planted world: two owners, one composite key between them. */
function world(overrides: Partial<CatalogueInput> = {}): CatalogueInput {
  const registry = { identity_access: ["awcms_b"], booking: ["awcms_a"] };

  return {
    tables: [
      { name: "awcms_a", tenantScoped: true },
      { name: "awcms_b", tenantScoped: true }
    ],
    fks: [fk({})],
    owners: new Map([
      ["awcms_a", "booking"],
      ["awcms_b", "identity_access"]
    ]),
    registry,
    moduleKeys: new Set(["identity_access", "booking"]),
    nonModuleOwners,
    literalWriters: new Map(),
    singleColumnLedger: new Set(),
    crossOwnerPairs: new Set(["booking -> identity_access"]),
    cascadeExceptions: [],
    ...overrides
  };
}

describe("classifyFk", () => {
  test("classes", () => {
    expect(classifyFk(fk({ parent: "awcms_tenants" }))).toBe("tenant-root");
    expect(classifyFk(fk({ parentTenantScoped: false }))).toBe("global-side");
    expect(classifyFk(fk({}))).toBe("composite-tenant-safe");
    expect(classifyFk(fk({ cols: ["b_id"], refCols: ["id"] }))).toBe(
      "unsafe-key"
    );
    // tenant_id on only one side of the pairing is not tenant-safe.
    expect(
      classifyFk(
        fk({ cols: ["tenant_id", "b_id"], refCols: ["id", "tenant_id"] })
      )
    ).toBe("unsafe-key");
  });
});

describe("findCatalogueProblems on planted input", () => {
  test("the planted world is clean", () => {
    expect(findCatalogueProblems(world())).toEqual([]);
  });

  test("a table with no owner is refused", () => {
    const problems = findCatalogueProblems(
      world({ owners: new Map([["awcms_a", "booking"]]) })
    );

    expect(problems.join("\n")).toContain(
      "table awcms_b (tenant-scoped) has no module owner"
    );
  });

  test("a stale registry entry, an unknown owner and a double listing are refused", () => {
    const problems = findCatalogueProblems(
      world({
        registry: {
          identity_access: ["awcms_b", "awcms_gone"],
          booking: ["awcms_a"],
          ghost_module: ["awcms_b"]
        }
      })
    ).join("\n");

    expect(problems).toContain("no such table exists");
    expect(problems).toContain('owner "ghost_module"');
    expect(problems).toContain("listed under two owners");
  });

  test("a registry owner that contradicts the literal writer is refused", () => {
    const problems = findCatalogueProblems(
      world({ literalWriters: new Map([["awcms_a", ["identity_access"]]]) })
    ).join("\n");

    expect(problems).toContain(
      "registered to booking but the module that writes it literally is identity_access"
    );
  });

  test("a single-column tenant key must be ledgered, and the ledger only shrinks", () => {
    const single = fk({ cols: ["b_id"], refCols: ["id"] });
    const key = fkKey(single);

    expect(
      findCatalogueProblems(world({ fks: [single] })).join("\n")
    ).toContain(`foreign key ${key}`);
    expect(
      findCatalogueProblems(
        world({ fks: [single], singleColumnLedger: new Set([key]) })
      )
    ).toEqual([]);
    expect(
      findCatalogueProblems(
        world({ singleColumnLedger: new Set(["awcms_a.x -> awcms_b(id)"]) })
      ).join("\n")
    ).toContain("the ledger only shrinks");
  });

  test("a cross-owner pair must be recorded, and a pair without a key is refused", () => {
    expect(
      findCatalogueProblems(world({ crossOwnerPairs: new Set() })).join("\n")
    ).toContain("booking -> identity_access");
    expect(
      findCatalogueProblems(
        world({
          crossOwnerPairs: new Set([
            "booking -> identity_access",
            "booking -> tax"
          ])
        })
      ).join("\n")
    ).toContain('lists "booking -> tax"');
  });

  test("cascade: allowed inside one owner, else needs a reasoned and still-live exception", () => {
    const cascade = fk({ deleteAction: "c" });
    const key = fkKey(cascade);

    expect(
      findCatalogueProblems(world({ fks: [cascade] })).join("\n")
    ).toContain("ON DELETE CASCADE across owners");
    expect(
      findCatalogueProblems(
        world({
          fks: [cascade],
          cascadeExceptions: [{ key, reason: "deliberate" }]
        })
      )
    ).toEqual([]);
    expect(
      findCatalogueProblems(
        world({ cascadeExceptions: [{ key, reason: "deliberate" }] })
      ).join("\n")
    ).toContain("is not an ON DELETE CASCADE key of the catalog any more");
    expect(
      findCatalogueProblems(
        world({
          fks: [cascade],
          cascadeExceptions: [{ key, reason: " " }]
        })
      ).join("\n")
    ).toContain("has no reason");

    // Same owner on both sides: an aggregate, no exception needed.
    expect(
      findCatalogueProblems(
        world({
          fks: [cascade],
          owners: new Map([
            ["awcms_a", "booking"],
            ["awcms_b", "booking"]
          ]),
          registry: { booking: ["awcms_a", "awcms_b"] },
          crossOwnerPairs: new Set()
        })
      )
    ).toEqual([]);
  });

  test("a cascade from a root key (tenant_id to awcms_tenants) needs an exception too", () => {
    const root = fk({
      child: "awcms_a",
      parent: "awcms_tenants",
      cols: ["tenant_id"],
      refCols: ["id"],
      deleteAction: "c",
      parentTenantScoped: false
    });
    const base = world({
      tables: [
        { name: "awcms_a", tenantScoped: true },
        { name: "awcms_b", tenantScoped: true },
        { name: "awcms_tenants", tenantScoped: false }
      ],
      owners: new Map([
        ["awcms_a", "booking"],
        ["awcms_b", "identity_access"],
        ["awcms_tenants", "identity_access"]
      ]),
      registry: {
        identity_access: ["awcms_b", "awcms_tenants"],
        booking: ["awcms_a"]
      },
      fks: [root],
      crossOwnerPairs: new Set()
    });

    expect(findCatalogueProblems(base).join("\n")).toContain(
      "ON DELETE CASCADE across owners"
    );
    expect(
      findCatalogueProblems({
        ...base,
        cascadeExceptions: [{ key: fkKey(root), reason: "deliberate" }]
      })
    ).toEqual([]);
  });
});

describe("the shipped registry (no database needed)", () => {
  test("no table is listed twice and every owner is a module or a named non-module owner", () => {
    const all = Object.values(TABLE_OWNERSHIP_REGISTRY).flat();

    expect(new Set(all).size).toBe(all.length);
    expect(TABLE_OWNERS.size).toBe(all.length);

    for (const owner of Object.keys(TABLE_OWNERSHIP_REGISTRY)) {
      expect(moduleKeys.has(owner) || nonModuleOwners.has(owner)).toBe(true);
    }
  });

  test("the 17 tables the #1544 research found without a literal writer all have an owner", () => {
    for (const table of [
      "awcms_abac_policy_versions",
      "awcms_access_assignments",
      "awcms_bff_clients",
      "awcms_blog_redirects",
      "awcms_email_worker_categories",
      "awcms_entitlements",
      "awcms_hr_commission_transitions",
      "awcms_idempotency_keys",
      "awcms_identity_mfa_factors",
      "awcms_identity_mfa_recovery_codes",
      "awcms_omes_backup_snapshots",
      "awcms_omes_deployments",
      "awcms_omes_health_snapshots",
      "awcms_permissions",
      "awcms_plan_entitlements",
      "awcms_plans",
      "awcms_profile_entity_links"
    ]) {
      expect(TABLE_OWNERS.get(table)).toBeDefined();
    }
  });

  test("every OMES cascade to awcms_tenants is a reasoned exception citing the issue", () => {
    const omes = CASCADE_EXCEPTIONS.filter((entry) =>
      entry.key.startsWith("awcms_omes_")
    );

    expect(omes).toHaveLength(16);

    for (const entry of omes) {
      expect(entry.key.endsWith("-> awcms_tenants(id)")).toBe(true);
      expect(entry.reason).toContain("#1747");
      expect(entry.reason).toContain("#1544");
      expect(TABLE_OWNERS.get(entry.key.split(".")[0]!)).toBe("omes_control");
    }
  });

  test("pairs are unique and never self-pairs", () => {
    expect(new Set(CROSS_OWNER_FK_PAIRS).size).toBe(
      CROSS_OWNER_FK_PAIRS.length
    );

    for (const pair of CROSS_OWNER_FK_PAIRS) {
      const [child, parent] = pair.split(" -> ");

      expect(child).not.toBe(parent);
    }
  });
});
