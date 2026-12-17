import { describe, expect, test } from "bun:test";

import {
  countKeysOverGranterBound,
  type TargetPermission
} from "../src/modules/identity-access/application/granter-bounds";
import { resolveAssignableRoleIds } from "../src/modules/identity-access/application/role-assignability";
import {
  rolePickerDisabled,
  rolePickerLabel,
  rolePickerNote
} from "../src/lib/ui/role-picker-note";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000ff";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";

type Key = [string, string, string];

/** Fake transaction: records every query and answers the three reads the flag makes. */
function fakeTx(rows: {
  rolePermissions: Record<string, Key[]>;
  held: Key[];
  isOwner?: boolean;
}) {
  const queries: string[] = [];
  const toRow = ([m, a, c]: Key) => ({
    id: `${m}.${a}.${c}`,
    module_key: m,
    activity_code: a,
    action: c,
    scope: "tenant"
  });
  const tx = ((strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    queries.push(sql);
    if (sql.includes("SELECT rp.role_id")) {
      return Promise.resolve(
        Object.entries(rows.rolePermissions).flatMap(([roleId, keys]) =>
          keys.map((key) => ({ role_id: roleId, ...toRow(key) }))
        )
      );
    }
    if (sql.includes("r.role_code = 'owner'")) {
      return Promise.resolve(rows.isOwner ? [{}] : []);
    }
    if (sql.includes("SELECT DISTINCT p.module_key")) {
      return Promise.resolve(rows.held.map(toRow));
    }
    return Promise.resolve([]);
  }) as unknown as Bun.SQL;

  return { tx, queries };
}

const roles = [
  { id: "r-small", isSystem: false },
  { id: "r-big", isSystem: false },
  { id: "r-empty", isSystem: false },
  { id: "r-owner", isSystem: true }
];

const rolePermissions: Record<string, Key[]> = {
  "r-small": [["a", "b", "read"]],
  "r-big": [
    ["a", "b", "read"],
    ["a", "b", "delete"]
  ],
  "r-owner": [["a", "b", "read"]]
};

describe("resolveAssignableRoleIds", () => {
  test("a role within the holdings is assignable, one key over is not", async () => {
    const { tx } = fakeTx({ rolePermissions, held: [["a", "b", "read"]] });
    const ids = await resolveAssignableRoleIds(tx, TENANT, ACTOR, roles);

    expect(ids.has("r-small")).toBe(true);
    expect(ids.has("r-big")).toBe(false);
  });

  test("a role with no permissions is assignable", async () => {
    const { tx } = fakeTx({ rolePermissions, held: [] });

    expect(
      (await resolveAssignableRoleIds(tx, TENANT, ACTOR, roles)).has("r-empty")
    ).toBe(true);
  });

  test("a system role is never assignable, even to the owner", async () => {
    const { tx } = fakeTx({ rolePermissions, held: [], isOwner: true });
    const ids = await resolveAssignableRoleIds(tx, TENANT, ACTOR, roles);

    expect(ids.has("r-owner")).toBe(false);
  });

  test("the owner exception makes every custom role assignable", async () => {
    const { tx } = fakeTx({ rolePermissions, held: [], isOwner: true });
    const ids = await resolveAssignableRoleIds(tx, TENANT, ACTOR, roles);

    expect([...ids].sort()).toEqual(["r-big", "r-empty", "r-small"]);
  });

  test("the query count does not grow with the number of roles", async () => {
    const build = (count: number) => {
      const many = Array.from({ length: count }, (_, i) => ({
        id: `r-${i}`,
        isSystem: false
      }));
      const perms = Object.fromEntries(
        many.map((role) => [role.id, [["a", "b", "read"]] as Key[]])
      );

      return {
        many,
        ...fakeTx({ rolePermissions: perms, held: [["a", "b", "read"]] })
      };
    };
    const one = build(1);
    const forty = build(40);

    await resolveAssignableRoleIds(one.tx, TENANT, ACTOR, one.many);
    await resolveAssignableRoleIds(forty.tx, TENANT, ACTOR, forty.many);

    expect(forty.queries.length).toBe(one.queries.length);
    expect(
      forty.queries.filter((sql) => sql.includes("SELECT rp.role_id"))
    ).toHaveLength(1);
  });

  test("reads take no lock", async () => {
    const { tx, queries } = fakeTx({ rolePermissions, held: [] });
    await resolveAssignableRoleIds(tx, TENANT, ACTOR, roles);

    expect(queries.some((sql) => /FOR (SHARE|UPDATE)/.test(sql))).toBe(false);
  });

  test("no roles, no queries", async () => {
    const { tx, queries } = fakeTx({ rolePermissions: {}, held: [] });

    expect((await resolveAssignableRoleIds(tx, TENANT, ACTOR, [])).size).toBe(
      0
    );
    expect(queries.length).toBe(0);
  });
});

describe("the shared memo", () => {
  const platformKey: TargetPermission = {
    id: "p",
    key: "platform.x.read",
    scope: "platform"
  };
  const tenantKey: TargetPermission = {
    id: "t",
    key: "a.b.read",
    scope: "tenant"
  };

  async function run(platformTenantId: string | null, owner: boolean) {
    const prior = process.env.PLATFORM_TENANT_ID;

    process.env.PLATFORM_TENANT_ID = platformTenantId ?? OTHER_TENANT;

    try {
      return await runPinned(platformTenantId, owner);
    } finally {
      if (prior === undefined) delete process.env.PLATFORM_TENANT_ID;
      else process.env.PLATFORM_TENANT_ID = prior;
    }
  }

  async function runPinned(platformTenantId: string | null, owner: boolean) {
    const queries: string[] = [];
    const tx = ((strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      queries.push(sql);
      if (sql.includes("r.role_code = 'owner'")) {
        return Promise.resolve(owner ? [{}] : []);
      }
      if (sql.includes("FROM awcms_tenants")) {
        return Promise.resolve(
          platformTenantId === null
            ? []
            : [{ id: platformTenantId, tenant_code: "platform" }]
        );
      }
      return Promise.resolve([]);
    }) as unknown as Bun.SQL;
    const memo = new Map();
    const first = await countKeysOverGranterBound(
      tx,
      TENANT,
      ACTOR,
      [tenantKey],
      memo
    );
    const second = await countKeysOverGranterBound(
      tx,
      TENANT,
      ACTOR,
      [platformKey],
      memo
    );
    const third = await countKeysOverGranterBound(
      tx,
      TENANT,
      ACTOR,
      [platformKey],
      memo
    );

    return {
      first,
      second,
      third,
      queries,
      memo,
      lookups: queries.filter((sql) => sql.includes("FROM awcms_tenants"))
        .length
    };
  }

  test("an owner in a non-platform tenant may not hand out a platform key; the lookup runs once", async () => {
    const result = await run(null, true);

    expect(result.first).toBe(0);
    expect(result.lookups).toBe(1);
    expect(result.second).toBe(1);
    expect(result.third).toBe(1);
    expect(result.memo.get(ACTOR).tenantIsPlatform).toBe(false);
  });

  test("an owner in the platform tenant may", async () => {
    const result = await run(TENANT, true);

    expect(result.second).toBe(0);
    expect(result.third).toBe(0);
    expect(result.memo.get(ACTOR).tenantIsPlatform).toBe(true);
  });
});

describe("role picker presentation", () => {
  const t = (msgid: string) => msgid;
  const role = { id: "x", roleCode: "editor", assignable: false };

  test("an assignable role is the bare code and never disabled", () => {
    const ok = { ...role, assignable: true };

    expect(rolePickerLabel(t, "enforce", ok)).toBe("editor");
    expect(rolePickerDisabled("enforce", ok)).toBe(false);
  });

  test("only enforce disables a non-assignable role", () => {
    expect(rolePickerDisabled("enforce", role)).toBe(true);
    expect(rolePickerDisabled("report", role)).toBe(false);
    expect(rolePickerDisabled("off", role)).toBe(false);
  });

  test("the note is honest about the mode", () => {
    expect(rolePickerNote(t, "enforce")).toBe(
      "Gives more access than you hold"
    );
    expect(rolePickerNote(t, "report")).toContain(
      "will be refused once enforcement is on"
    );
    expect(rolePickerNote(t, "off")).toContain("not enforced");
    expect(rolePickerLabel(t, "report", role)).toContain("editor");
  });
});
