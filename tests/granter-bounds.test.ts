import { describe, expect, test } from "bun:test";

import * as granterBounds from "../src/modules/identity-access/application/granter-bounds";
import {
  assertRolesWithinGranterBounds,
  countKeysOverBound,
  countKeysOverGranterBound,
  DEFAULT_GRANTER_BOUND_MODE,
  resolveGranterBoundMode,
  RoleNotWithinHoldingsError,
  type GranterHoldings,
  type TargetPermission
} from "../src/modules/identity-access/application/granter-bounds";
import { assignRole } from "../src/modules/identity-access/application/user-admin";

const TENANT = "00000000-0000-4000-8000-000000000001";
const GRANTER = "00000000-0000-4000-8000-0000000000a1";
const TARGET_USER = "00000000-0000-4000-8000-0000000000a2";
const ROLE = "00000000-0000-4000-8000-0000000000b1";

const perm = (key: string, scope = "tenant"): TargetPermission => ({
  id: key,
  key,
  scope
});

const NOT_OWNER = { isOwner: false, tenantIsPlatform: false };

describe("resolveGranterBoundMode", () => {
  test("defaults to report when unset or empty", () => {
    expect(DEFAULT_GRANTER_BOUND_MODE).toBe("report");
    expect(resolveGranterBoundMode({})).toBe("report");
    expect(
      resolveGranterBoundMode({ IDENTITY_ACCESS_GRANTER_BOUND_MODE: "  " })
    ).toBe("report");
  });

  test("reads the three states, trimming whitespace", () => {
    for (const mode of ["off", "report", "enforce"] as const) {
      expect(
        resolveGranterBoundMode({
          IDENTITY_ACCESS_GRANTER_BOUND_MODE: ` ${mode} `
        })
      ).toBe(mode);
    }
  });

  test("an unrecognized non-empty value fails closed to enforce", () => {
    for (const value of ["enforse", "ENFORCE", "Report", "on", "0"]) {
      expect(
        resolveGranterBoundMode({ IDENTITY_ACCESS_GRANTER_BOUND_MODE: value })
      ).toBe("enforce");
    }
  });
});

describe("countKeysOverBound: the set arithmetic", () => {
  const bound = new Set(["a.b.read", "a.b.write"]);

  test("a strict subset is within the bound", () => {
    expect(countKeysOverBound([perm("a.b.read")], bound, NOT_OWNER)).toBe(0);
  });

  test("an equal set is within the bound", () => {
    expect(
      countKeysOverBound(
        [perm("a.b.read"), perm("a.b.write")],
        bound,
        NOT_OWNER
      )
    ).toBe(0);
  });

  test("one key over the bound is counted", () => {
    expect(
      countKeysOverBound(
        [perm("a.b.read"), perm("a.b.delete")],
        bound,
        NOT_OWNER
      )
    ).toBe(1);
  });

  test("an empty bound refuses any non-empty target", () => {
    expect(countKeysOverBound([perm("a.b.read")], new Set(), NOT_OWNER)).toBe(
      1
    );
  });

  test("owner exception: every tenant-scoped key is within the bound, excluded keys included", () => {
    expect(
      countKeysOverBound(
        [perm("hr_workforce.geolocation_evidence.configure")],
        new Set(),
        { isOwner: true, tenantIsPlatform: false }
      )
    ).toBe(0);
  });

  test("owner exception: platform-scoped keys only in the platform tenant", () => {
    const platformKey = perm("tenant_admin.tenants.provision", "platform");

    expect(
      countKeysOverBound([platformKey], new Set(), {
        isOwner: true,
        tenantIsPlatform: false
      })
    ).toBe(1);
    expect(
      countKeysOverBound([platformKey], new Set(), {
        isOwner: true,
        tenantIsPlatform: true
      })
    ).toBe(0);
  });
});

/**
 * A fake transaction that answers by the SQL text. The bound is read from the
 * rows below, which is how the three holdings cases (scope-confined excluded,
 * group-derived included) are exercised: the tenant-wide filter lives in the
 * query (`grants.scope_type = 'tenant'`), so the test pins that the query asks
 * for it and the fake returns what that query would.
 */
function fakeTx(rows: {
  targetKeys: Array<[string, string, string]>;
  heldKeys: Array<[string, string, string]>;
  isOwner?: boolean;
}) {
  const queries: string[] = [];
  const audits: unknown[][] = [];
  const toRow = ([m, a, c]: [string, string, string]) => ({
    id: `${m}.${a}.${c}`,
    module_key: m,
    activity_code: a,
    action: c,
    scope: "tenant"
  });
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    queries.push(sql);
    if (sql.includes("INSERT INTO awcms_audit_events")) {
      audits.push(values);
      return Promise.resolve([]);
    }
    if (sql.includes("FOR SHARE")) return Promise.resolve([{}]);
    if (
      sql.includes("FROM awcms_role_permissions rp") &&
      !sql.includes("grants")
    ) {
      return Promise.resolve(rows.targetKeys.map(toRow));
    }
    if (sql.includes("r.role_code = 'owner'")) {
      return Promise.resolve(rows.isOwner ? [{}] : []);
    }
    if (sql.includes("SELECT DISTINCT p.module_key")) {
      return Promise.resolve(rows.heldKeys.map(toRow));
    }
    return Promise.resolve([]);
  }) as unknown as Bun.SQL;

  return { tx, queries, audits };
}

const input = {
  tenantId: TENANT,
  granterTenantUserId: GRANTER,
  roleIds: [ROLE],
  path: "assign_role" as const,
  resourceType: "tenant_user",
  resourceId: TARGET_USER
};

describe("assertRolesWithinGranterBounds: the switch", () => {
  const over = {
    targetKeys: [
      ["a", "b", "read"],
      ["a", "b", "delete"]
    ] as Array<[string, string, string]>,
    heldKeys: [["a", "b", "read"]] as Array<[string, string, string]>
  };

  test("off runs no query at all", async () => {
    const { tx, queries } = fakeTx(over);
    await assertRolesWithinGranterBounds(tx, input, "off");
    expect(queries).toEqual([]);
  });

  test("report records what it would have refused, and does not refuse", async () => {
    const { tx, audits } = fakeTx(over);
    await assertRolesWithinGranterBounds(tx, input, "report");
    expect(audits).toHaveLength(1);
    const payload = JSON.stringify(audits[0]);
    expect(payload).toContain("grant_bound_would_refuse");
    expect(payload).toContain('"keysOverBound":1');
    // Never the keys themselves.
    expect(payload).not.toContain("a.b.delete");
  });

  test("enforce records the refusal, then throws", async () => {
    const { tx, audits } = fakeTx(over);
    await expect(
      assertRolesWithinGranterBounds(tx, input, "enforce")
    ).rejects.toThrow(RoleNotWithinHoldingsError);
    expect(JSON.stringify(audits[0])).toContain("grant_bound_refused");
  });

  test("a grant within the bound writes nothing in any mode", async () => {
    for (const mode of ["report", "enforce"] as const) {
      const { tx, audits } = fakeTx({
        targetKeys: [["a", "b", "read"]],
        heldKeys: [
          ["a", "b", "read"],
          ["a", "b", "write"]
        ]
      });
      await assertRolesWithinGranterBounds(tx, input, mode);
      expect(audits).toEqual([]);
    }
  });

  test("the owner exception skips the holdings read", async () => {
    const { tx, queries, audits } = fakeTx({
      targetKeys: [["hr_workforce", "geolocation_evidence", "configure"]],
      heldKeys: [],
      isOwner: true
    });
    await assertRolesWithinGranterBounds(tx, input, "enforce");
    expect(audits).toEqual([]);
    expect(
      queries.some((q) => q.includes("SELECT DISTINCT p.module_key"))
    ).toBe(false);
  });

  test("holdings are read tenant-wide only, and the role row is locked FOR SHARE first", async () => {
    const { tx, queries } = fakeTx(over);
    await assertRolesWithinGranterBounds(tx, input, "report");
    expect(queries[0]).toContain("FOR SHARE");
    const held = queries.find((q) =>
      q.includes("SELECT DISTINCT p.module_key")
    );
    expect(held).toContain("grants.scope_type = 'tenant'");
    expect(held).toContain("r.deleted_at IS NULL");
  });
});

describe("the scope argument (ADR-0191 amendment 4)", () => {
  const A = { scopeType: "office", scopeId: "aaaa" };
  const B = { scopeType: "office", scopeId: "bbbb" };

  /** K1 is held tenant-wide; K2 only at the scopes named in `scopedAt`. */
  function scopedTx(scopedAt: string[]) {
    const queries: string[] = [];
    const row = (action: string) => ({
      module_key: "a",
      activity_code: "b",
      action
    });
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");

      queries.push(sql);
      if (sql.includes("r.role_code = 'owner'")) return Promise.resolve([]);
      if (sql.includes("grants.scope_type <> 'tenant'")) {
        const asked = values.find(Array.isArray) as string[];

        return Promise.resolve(
          asked.some((key) => scopedAt.includes(key)) ? [row("two")] : []
        );
      }
      if (sql.includes("grants.scope_type = 'tenant'")) {
        return Promise.resolve([row("one")]);
      }

      return Promise.resolve([]);
    }) as unknown as Bun.SQL;

    return { tx, queries };
  }

  const targets = [perm("a.b.one"), perm("a.b.two")];

  test("without it no scoped grant is read: the callers that pass none keep their answer and their queries", async () => {
    for (const scopes of [undefined, []]) {
      const { tx, queries } = scopedTx(["office:aaaa"]);

      expect(
        await countKeysOverGranterBound(
          tx,
          TENANT,
          GRANTER,
          targets,
          undefined,
          scopes
        )
      ).toBe(1);
      expect(queries.some((q) => q.includes("<> 'tenant'"))).toBe(false);
      // `activeRoleGrants` is a nested fragment, so it counts as a query here.
      expect(
        queries.filter((q) => q.includes("SELECT DISTINCT p.module_key"))
      ).toHaveLength(1);
    }
  });

  test("a scoped key counts at the named scope only", async () => {
    const { tx } = scopedTx(["office:aaaa"]);
    const over = (scope: typeof A) =>
      countKeysOverGranterBound(tx, TENANT, GRANTER, targets, undefined, [
        scope
      ]);

    expect(await over(A)).toBe(0);
    expect(await over(B)).toBe(1);
  });

  test("one memo never answers a tenant-wide or another scope's question from a scoped one", async () => {
    const { tx } = scopedTx(["office:aaaa"]);
    const memo = new Map<string, GranterHoldings>();
    const over = (scopes?: Array<typeof A>) =>
      countKeysOverGranterBound(tx, TENANT, GRANTER, targets, memo, scopes);

    expect(await over([A])).toBe(0);
    expect(await over()).toBe(1);
    expect(await over([B])).toBe(1);
    expect(await over([A])).toBe(0);
    expect([...memo.keys()]).toContain(GRANTER);
  });

  test("scoped keys stop counting while scope-qualified evaluation is rolled back", async () => {
    const { tx, queries } = scopedTx(["office:aaaa"]);

    expect(
      await granterBounds.fetchScopedPermissionKeySet(
        tx,
        TENANT,
        GRANTER,
        [A],
        false
      )
    ).toEqual(new Set());
    expect(queries).toEqual([]);
  });

  test("the scope rule runs no query at all in off", async () => {
    const { tx, queries } = scopedTx([]);

    await granterBounds.assertScopeWithinGranterBounds(
      tx,
      {
        tenantId: TENANT,
        granterTenantUserId: GRANTER,
        scope: { ...A, ancestorScopes: [] },
        path: "assign_business_scope",
        resourceType: "tenant_user",
        resourceId: TARGET_USER,
        now: new Date()
      },
      "off"
    );
    expect(queries).toEqual([]);
  });
});

describe("assignRole: ordering", () => {
  test("a self-assignment is still refused before any read (unswitched)", async () => {
    const { tx, queries } = fakeTx({ targetKeys: [], heldKeys: [] });
    await expect(
      assignRole(
        tx as unknown as Bun.TransactionSQL,
        TENANT,
        GRANTER,
        GRANTER,
        ROLE
      )
    ).rejects.toThrow("cannot be assigned to yourself");
    // The only statement is the refusal's own audit row (ADR-0191 section 3):
    // no grant, role or holdings data is read before the refusal.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("INSERT INTO awcms_audit_events");
  });
});

describe("the call sites are pinned (the full gate is access:granter-bounds:check)", () => {
  // ADR-0191 section 4's full gate lives in `scripts/granter-bounds-writers-check.ts`
  // (and `tests/granter-bounds-writers-gate.test.ts`). This pins WHICH path each
  // call records, so one cannot be mislabelled or lose its call unnoticed.
  const SITES: Array<[string, string]> = [
    [
      "src/modules/identity-access/application/user-admin.ts",
      'path: "assign_role"'
    ],
    [
      "src/modules/identity-access/application/user-admin.ts",
      'path: "assign_role_to_group"'
    ],
    [
      "src/modules/identity-access/application/role-admin.ts",
      'path: "grant_permission_to_role"'
    ],
    [
      "src/modules/identity-access/application/role-admin.ts",
      'path: "restore_role"'
    ],
    [
      "src/modules/identity-access/application/user-group-admin.ts",
      'path: "add_group_member"'
    ],
    [
      "src/modules/identity-access/application/invitation-admin.ts",
      'path: "create_invitation"'
    ],
    [
      "src/modules/identity-access/application/self-registration.ts",
      'path: "approve_registration"'
    ],
    [
      "src/pages/api/v1/access/delegated-grants/index.ts",
      'path: "approve_delegated_access"'
    ],
    [
      "src/modules/identity-access/application/business-scope-assignment-service.ts",
      'path: "assign_business_scope"'
    ]
  ];

  for (const [file, marker] of SITES) {
    test(`${file} calls the helper with ${marker}`, async () => {
      const source = await Bun.file(file).text();
      expect(source).toContain("assertRolesWithinGranterBounds(tx, {");
      expect(source).toContain(marker);
    });
  }

  test("the routes map the refusal to 409 ROLE_NOT_WITHIN_HOLDINGS", async () => {
    for (const file of [
      "src/pages/api/v1/access/assignments.ts",
      "src/pages/api/v1/roles/[id]/permissions.ts",
      "src/pages/api/v1/roles/[id]/restore.ts",
      "src/pages/api/v1/user-groups/members.ts",
      "src/pages/api/v1/access/delegated-grants/index.ts"
    ]) {
      const source = await Bun.file(file).text();
      expect(source).toMatch(
        /instanceof RoleNotWithinHoldingsError\)\s*\{\s*return fail\(\s*409,\s*"ROLE_NOT_WITHIN_HOLDINGS"/
      );
    }

    for (const file of [
      "src/pages/api/v1/invitations/index.ts",
      "src/pages/api/v1/registration-requests/[id]/approve.ts"
    ]) {
      const source = await Bun.file(file).text();
      expect(source).toMatch(
        /outcome === "role_not_within_holdings"\)\s*\{\s*(\/\/[^\n]*\s*)*return fail\(\s*409,\s*"ROLE_NOT_WITHIN_HOLDINGS"/
      );
    }
  });
});
