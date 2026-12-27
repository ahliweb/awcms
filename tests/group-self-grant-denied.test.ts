import { describe, expect, test } from "bun:test";

import {
  SelfAssignmentError,
  assignRoleToGroup
} from "../src/modules/identity-access/application/user-admin";
import { addUserGroupMember } from "../src/modules/identity-access/application/user-group-admin";

/** The audit writer binds the row array through `sql.json`; read the row back. */
function auditRow(bound: unknown): Record<string, unknown> {
  const rows = (typeof bound === "string" ? JSON.parse(bound) : bound) as Array<
    Record<string, unknown>
  >;
  return rows[0]!;
}

const TENANT = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const GROUP = "00000000-0000-4000-8000-0000000000c1";
const ROLE = "00000000-0000-4000-8000-0000000000b1";

/** A fake transaction that answers by the table named in the SQL text. */
function fakeTx(rows: { membership?: boolean; heldRole?: boolean }) {
  const writes: string[] = [];
  const queries: string[] = [];
  const audits: unknown[] = [];
  const tx = ((
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<unknown[]> => {
    const sql = strings.join("?");
    queries.push(sql);
    if (sql.includes("INSERT INTO awcms_audit_events")) {
      audits.push(auditRow(values[0]));
      return Promise.resolve([]);
    }
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(sql);
    if (sql.includes("FOR UPDATE")) return Promise.resolve([{}]);
    if (sql.includes("FROM awcms_user_group_members")) {
      return Promise.resolve(rows.membership ? [{}] : []);
    }
    if (sql.includes("FROM awcms_access_policies p")) {
      return Promise.resolve(rows.heldRole ? [{}] : []);
    }
    if (sql.includes("source <> 'local'")) {
      return Promise.resolve([]);
    }
    if (sql.includes("group_exists")) {
      return Promise.resolve([
        { group_exists: false, role_exists: false, role_is_system: false }
      ]);
    }
    if (sql.startsWith("\n    INSERT INTO awcms_user_group_members")) {
      return Promise.resolve([{ id: "m1" }]);
    }
    return Promise.resolve([]);
  }) as unknown as Bun.TransactionSQL;
  return { tx, writes, queries, audits };
}

describe("assignRoleToGroup: no role is granted to a group the actor belongs to", () => {
  test("refuses when the actor is a current member, before any write", async () => {
    const { tx, writes, audits } = fakeTx({ membership: true });
    await expect(
      assignRoleToGroup(tx, TENANT, ACTOR, GROUP, ROLE)
    ).rejects.toThrow(SelfAssignmentError);
    expect(writes).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "grant_self_assign_refused",
      severity: "warning",
      actor_tenant_user_id: ACTOR,
      resource_type: "user_group",
      resource_id: GROUP,
      attributes: {
        rule: "self_assign",
        path: "assign_role_to_group",
        roleId: ROLE
      }
    });
  });

  test("locks the group row first, then reads membership, before any other query", async () => {
    const { tx, queries } = fakeTx({ membership: true });
    await assignRoleToGroup(tx, TENANT, ACTOR, GROUP, ROLE).catch(() => {});
    // lock, membership read, then the refusal's audit row
    expect(queries).toHaveLength(3);
    expect(queries[0]).toContain("FROM awcms_user_groups");
    expect(queries[0]).toContain("FOR UPDATE");
    expect(queries[1]).toContain("FROM awcms_user_group_members");
  });

  test("a non-member is not refused for this reason", async () => {
    const { tx } = fakeTx({ membership: false });
    await expect(
      assignRoleToGroup(tx, TENANT, ACTOR, GROUP, ROLE)
    ).rejects.toThrow("does not reference a live record");
  });
});

describe("addUserGroupMember: no self-add to a group that holds a role", () => {
  test("refuses adding yourself to a group holding a live role grant", async () => {
    const { tx, writes, audits } = fakeTx({ heldRole: true });
    await expect(
      addUserGroupMember(tx, TENANT, ACTOR, {
        userGroupId: GROUP,
        tenantUserId: ACTOR
      })
    ).rejects.toThrow(SelfAssignmentError);
    expect(writes).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "grant_self_assign_refused",
      severity: "warning",
      actor_tenant_user_id: ACTOR,
      resource_type: "user_group",
      resource_id: GROUP,
      attributes: { rule: "self_assign", path: "add_group_member" }
    });
    expect(JSON.stringify(audits[0])).not.toContain("permission");
  });

  test("orders: directory check, lock, held-roles read, and only then the INSERT", async () => {
    const { tx, queries } = fakeTx({ heldRole: false });
    await addUserGroupMember(tx, TENANT, ACTOR, {
      userGroupId: GROUP,
      tenantUserId: ACTOR
    });
    expect(queries[0]).toContain("source <> 'local'");
    expect(queries[1]).toContain("FOR UPDATE");
    expect(queries[2]).toContain("FROM awcms_access_policies");
    expect(queries[3]).toContain("INSERT INTO awcms_user_group_members");
  });

  test("adding another person takes no exclusive lock (only the FOR SHARE of the bound check)", async () => {
    const { tx, queries } = fakeTx({ heldRole: true });
    await addUserGroupMember(tx, TENANT, ACTOR, {
      userGroupId: GROUP,
      tenantUserId: OTHER
    });
    expect(queries.some((q) => q.includes("FOR UPDATE"))).toBe(false);
    expect(queries.some((q) => q.includes("FOR SHARE"))).toBe(true);
  });

  test("in off mode adding another person runs no bound read and takes no lock", async () => {
    const previous = process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;

    try {
      process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = "off";
      const { tx, queries } = fakeTx({ heldRole: true });

      await addUserGroupMember(tx, TENANT, ACTOR, {
        userGroupId: GROUP,
        tenantUserId: OTHER
      });
      expect(queries.some((q) => q.includes("FOR SHARE"))).toBe(false);
      expect(queries.some((q) => q.includes("FOR UPDATE"))).toBe(false);
      expect(
        queries.some((q) => q.includes("FROM awcms_access_policies p"))
      ).toBe(false);
    } finally {
      if (previous === undefined)
        delete process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;
      else process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = previous;
    }
  });

  test("the self-add refusal is unswitched: refused in every bound mode", async () => {
    const previous = process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;

    try {
      for (const mode of ["off", "report", "enforce"]) {
        process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = mode;
        const { tx, writes, audits } = fakeTx({ heldRole: true });

        await expect(
          addUserGroupMember(tx, TENANT, ACTOR, {
            userGroupId: GROUP,
            tenantUserId: ACTOR
          })
        ).rejects.toBeInstanceOf(SelfAssignmentError);
        expect(writes).toEqual([]);
        expect(audits).toHaveLength(1);
      }
    } finally {
      if (previous === undefined)
        delete process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;
      else process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = previous;
    }
  });

  test("ids are compared in normalized form, in every bound mode", async () => {
    const previous = process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;

    try {
      for (const mode of ["off", "report", "enforce"]) {
        process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = mode;
        const { tx, writes, audits } = fakeTx({ heldRole: true });

        await expect(
          addUserGroupMember(tx, TENANT, ACTOR, {
            userGroupId: GROUP,
            tenantUserId: ACTOR.toUpperCase()
          })
        ).rejects.toBeInstanceOf(SelfAssignmentError);
        expect(writes).toEqual([]);
        expect(audits).toHaveLength(1);
      }
    } finally {
      if (previous === undefined)
        delete process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;
      else process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = previous;
    }
  });

  test("allows adding yourself to a group that holds no role", async () => {
    const { tx, writes } = fakeTx({ heldRole: false });
    const result = await addUserGroupMember(tx, TENANT, ACTOR, {
      userGroupId: GROUP,
      tenantUserId: ACTOR
    });
    expect(result).toEqual({ added: true });
    expect(writes.length).toBeGreaterThan(0);
  });

  test("allows adding another person to a group that holds a role", async () => {
    const { tx } = fakeTx({ heldRole: true });
    const result = await addUserGroupMember(tx, TENANT, ACTOR, {
      userGroupId: GROUP,
      tenantUserId: OTHER
    });
    expect(result).toEqual({ added: true });
  });
});
