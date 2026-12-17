import { describe, expect, test } from "bun:test";

import {
  SelfAssignmentError,
  assignRoleToGroup
} from "../src/modules/identity-access/application/user-admin";
import { addUserGroupMember } from "../src/modules/identity-access/application/user-group-admin";

const TENANT = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const GROUP = "00000000-0000-4000-8000-0000000000c1";
const ROLE = "00000000-0000-4000-8000-0000000000b1";

/** A fake transaction that answers by the table named in the SQL text. */
function fakeTx(rows: {
  membership?: boolean;
  heldRole?: boolean;
  scim?: boolean;
}) {
  const writes: string[] = [];
  const queries: string[] = [];
  const tx = ((strings: TemplateStringsArray): Promise<unknown[]> => {
    const sql = strings.join("?");
    queries.push(sql);
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(sql);
    if (sql.includes("FROM awcms_user_group_members")) {
      return Promise.resolve(rows.membership ? [{}] : []);
    }
    if (sql.includes("FROM awcms_access_policies")) {
      return Promise.resolve(rows.heldRole ? [{}] : []);
    }
    if (sql.includes("source <> 'local'")) {
      return Promise.resolve(rows.scim ? [{}] : []);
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
  return { tx, writes, queries };
}

describe("assignRoleToGroup: no role is granted to a group the actor belongs to", () => {
  test("refuses when the actor is a current member, before any write", async () => {
    const { tx, writes } = fakeTx({ membership: true });
    await expect(
      assignRoleToGroup(tx, TENANT, ACTOR, GROUP, ROLE)
    ).rejects.toThrow(SelfAssignmentError);
    expect(writes).toEqual([]);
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
    const { tx, writes } = fakeTx({ heldRole: true });
    await expect(
      addUserGroupMember(tx, TENANT, ACTOR, {
        userGroupId: GROUP,
        tenantUserId: ACTOR
      })
    ).rejects.toThrow(SelfAssignmentError);
    expect(writes).toEqual([]);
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
