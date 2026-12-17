/**
 * A group is a subject (ADR-0081, Gelombang 3 PR 3.5 of #423), against a real
 * PostgreSQL.
 *
 * ## The failure this file is written against
 *
 * A group could have been built to confer permission KEYS. It would have looked
 * identical from the outside and it would have been wrong in a way nothing
 * observes: the subject would hold the keys while `subject.roles` stayed empty,
 * so a tenant's own `subject.roles in ["editor"]` policy would quietly stop
 * matching. An ALLOW policy that stops matching narrows (safe, someone notices);
 * a DENY policy that stops matching is INERT, which is a widening. SoD would go
 * the same way — its facts are keyed off the role grant.
 *
 * So the assertions below are not "membership works". They are: **the same
 * readers that see a direct grant see a group-derived one**, including the two
 * whose silence would be dangerous — `subject.roles` and the SoD resolver.
 *
 * That this holds at all is the payoff of ADR-0079: the group branch was added
 * to ONE fragment, so every reader gained it in one commit. This file is what
 * proves the claim rather than asserting the architecture.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listTenantUsers } from "../../src/modules/identity-access/application/access-directory";
import {
  fetchGrantedPermissionKeys,
  resolveTenantPrincipalForTenantUser
} from "../../src/modules/identity-access/application/auth-context";
import { resolveSoDAssignmentFacts } from "../../src/modules/identity-access/application/business-scope-facts";
import {
  assignRoleToGroup,
  SelfAssignmentError,
  unassignRoleFromGroup
} from "../../src/modules/identity-access/application/user-admin";
import {
  addUserGroupMember,
  createUserGroup,
  GroupExternallyManagedError,
  GroupMembershipTargetNotFoundError,
  listUserGroups,
  removeUserGroupMember,
  updateUserGroup
} from "../../src/modules/identity-access/application/user-group-admin";

const TENANT = "f6666666-6666-4666-8666-666666666666";
const ADMIN_USER = "f6000000-0000-4000-8000-000000000001";
const MEMBER_USER = "f6000000-0000-4000-8000-000000000002";
const OUTSIDER = "f6000000-0000-4000-8000-000000000003";
const EDITOR_ROLE = "f6000000-0000-4000-8000-0000000000a1";

const GRANTED_KEY = "blog_content.posts.read";

async function seedTenantUser(id: string, label: string): Promise<void> {
  const admin = getAdminSql();

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${`Display ${label}`})
    RETURNING id
  `) as { id: string }[];

  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${id}, ${TENANT}, ${identity[0]!.id})
  `;
}

async function seedFixtures(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'group-tenant', 'Group Tenant')
  `;

  await seedTenantUser(ADMIN_USER, "admin");
  await seedTenantUser(MEMBER_USER, "member");
  await seedTenantUser(OUTSIDER, "outsider");

  await admin`
    INSERT INTO awcms_roles (id, tenant_id, role_code, role_name)
    VALUES (${EDITOR_ROLE}, ${TENANT}, 'editor', 'Editor')
  `;

  const permission = (await admin`
    SELECT id FROM awcms_permissions
    WHERE module_key = 'blog_content' AND activity_code = 'posts' AND action = 'read'
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    VALUES (${TENANT}, ${EDITOR_ROLE}, ${permission[0]!.id})
  `;
}

/** Creates a group holding `editor`, with MEMBER_USER in it. Everything through the real writers. */
async function seedGroupGrant(): Promise<string> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    const group = await createUserGroup(tx, TENANT, ADMIN_USER, {
      groupCode: "editors",
      groupName: "Editors",
      description: null
    });

    await assignRoleToGroup(tx, TENANT, ADMIN_USER, group.id, EDITOR_ROLE);
    await addUserGroupMember(tx, TENANT, ADMIN_USER, {
      userGroupId: group.id,
      tenantUserId: MEMBER_USER
    });

    return group.id;
  });
}

/** Like `seedGroupGrant`, under another group code. */
async function seedGroupGrantNamed(code: string): Promise<string> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    const group = await createUserGroup(tx, TENANT, ADMIN_USER, {
      groupCode: code,
      groupName: code,
      description: null
    });
    await assignRoleToGroup(tx, TENANT, ADMIN_USER, group.id, EDITOR_ROLE);
    return group.id;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("a user group is a subject (ADR-0081)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedFixtures();
  });

  test("a group-derived role reaches EVERY reader, including subject.roles", async () => {
    await seedGroupGrant();

    const runtime = getRuntimeSql();
    const [principal, keys, facts, users] = await withTenantOrThrow(
      runtime,
      TENANT,
      async (tx) => [
        await resolveTenantPrincipalForTenantUser(tx, TENANT, MEMBER_USER),
        await fetchGrantedPermissionKeys(tx, TENANT, MEMBER_USER),
        await resolveSoDAssignmentFacts(tx, TENANT, MEMBER_USER, new Date()),
        await listTenantUsers(tx, TENANT)
      ]
    );

    // `subject.roles` — the one whose emptiness makes a DENY policy inert.
    expect(principal?.context.roles).toEqual(["editor"]);
    // RBAC.
    expect([...keys]).toContain(GRANTED_KEY);
    // SoD — blind here means it stops reporting conflicts and says so.
    expect(facts.map((fact) => fact.permissionKey)).toContain(GRANTED_KEY);
    // The admin listing.
    expect(users.find((user) => user.id === MEMBER_USER)?.roles).toEqual([
      "editor"
    ]);
  });

  test("a non-member of the same tenant gets nothing", async () => {
    await seedGroupGrant();

    const runtime = getRuntimeSql();
    const [principal, keys] = await withTenantOrThrow(
      runtime,
      TENANT,
      async (tx) => [
        await resolveTenantPrincipalForTenantUser(tx, TENANT, OUTSIDER),
        await fetchGrantedPermissionKeys(tx, TENANT, OUTSIDER)
      ]
    );

    expect(principal?.context.roles).toEqual([]);
    expect([...keys]).toEqual([]);
  });

  test("removing the member takes the role away immediately", async () => {
    const groupId = await seedGroupGrant();

    const runtime = getRuntimeSql();

    await withTenantOrThrow(runtime, TENANT, (tx) =>
      removeUserGroupMember(tx, TENANT, ADMIN_USER, {
        userGroupId: groupId,
        tenantUserId: MEMBER_USER
      })
    );

    const principal = await withTenantOrThrow(runtime, TENANT, (tx) =>
      resolveTenantPrincipalForTenantUser(tx, TENANT, MEMBER_USER)
    );

    expect(principal?.context.roles).toEqual([]);
  });

  test("revoking the GROUP's role takes it from every member at once", async () => {
    const groupId = await seedGroupGrant();

    const runtime = getRuntimeSql();

    const removed = await withTenantOrThrow(runtime, TENANT, (tx) =>
      unassignRoleFromGroup(tx, TENANT, ADMIN_USER, groupId, EDITOR_ROLE)
    );
    expect(removed).toBe(true);

    const keys = await withTenantOrThrow(runtime, TENANT, (tx) =>
      fetchGrantedPermissionKeys(tx, TENANT, MEMBER_USER)
    );

    expect([...keys]).toEqual([]);
  });

  test("a soft-deleted group grants nothing", async () => {
    // Soft-delete is the only lifecycle a group has today, and it has to be a
    // REVOCATION rather than a rename with side effects — otherwise a group
    // removed from the screen would keep conferring its roles.
    const groupId = await seedGroupGrant();

    await getAdminSql()`
      UPDATE awcms_user_groups SET deleted_at = now()
      WHERE tenant_id = ${TENANT} AND id = ${groupId}
    `;

    const keys = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      fetchGrantedPermissionKeys(tx, TENANT, MEMBER_USER)
    );

    expect([...keys]).toEqual([]);
  });

  test("a direct grant survives losing the group-derived one", async () => {
    // The two paths must not be able to cancel each other. Revoking a group's
    // role calls a DIFFERENT writer from revoking a person's, and this is what
    // says so against a database rather than by reading both.
    const groupId = await seedGroupGrant();
    const runtime = getRuntimeSql();

    await withTenantOrThrow(runtime, TENANT, async (tx) => {
      await tx`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
        VALUES (${TENANT}, 'tenant_user', ${MEMBER_USER}, ${EDITOR_ROLE}, 'tenant', ${TENANT})
      `;
    });

    await withTenantOrThrow(runtime, TENANT, (tx) =>
      unassignRoleFromGroup(tx, TENANT, ADMIN_USER, groupId, EDITOR_ROLE)
    );

    const principal = await withTenantOrThrow(runtime, TENANT, (tx) =>
      resolveTenantPrincipalForTenantUser(tx, TENANT, MEMBER_USER)
    );

    // Held once, through the surviving direct grant — not twice, and not zero.
    expect(principal?.context.roles).toEqual(["editor"]);
  });

  test("the listing shows the role count, which is what makes a group visible as an authority", async () => {
    const groupId = await seedGroupGrant();

    const groups = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      listUserGroups(tx, TENANT)
    );

    const group = groups.find((row) => row.id === groupId);

    expect(group?.memberCount).toBe(1);
    expect(group?.roleCount).toBe(1);
  });

  test("a directory-managed group refuses rename and membership", async () => {
    const groupId = await seedGroupGrant();

    await getAdminSql()`
      UPDATE awcms_user_groups
      SET source = 'scim', external_id = 'idp-editors'
      WHERE tenant_id = ${TENANT} AND id = ${groupId}
    `;

    const runtime = getRuntimeSql();

    await expect(
      withTenantOrThrow(runtime, TENANT, (tx) =>
        updateUserGroup(tx, TENANT, ADMIN_USER, groupId, {
          groupName: "Renamed",
          description: null
        })
      )
    ).rejects.toBeInstanceOf(GroupExternallyManagedError);

    await expect(
      withTenantOrThrow(runtime, TENANT, (tx) =>
        addUserGroupMember(tx, TENANT, ADMIN_USER, {
          userGroupId: groupId,
          tenantUserId: OUTSIDER
        })
      )
    ).rejects.toBeInstanceOf(GroupExternallyManagedError);

    // And the refusal is not a silent no-op: the existing grant still works.
    const keys = await withTenantOrThrow(runtime, TENANT, (tx) =>
      fetchGrantedPermissionKeys(tx, TENANT, MEMBER_USER)
    );
    expect([...keys]).toContain(GRANTED_KEY);
  });

  describe("a role never reaches the acting user through a group (ADR-0191)", () => {
    const addMember = (
      actor: string,
      groupId: string,
      tenantUserId: string
    ): Promise<{ added: boolean }> =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        addUserGroupMember(tx, TENANT, actor, {
          userGroupId: groupId,
          tenantUserId
        })
      );

    const grant = (actor: string, groupId: string): Promise<unknown> =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        assignRoleToGroup(tx, TENANT, actor, groupId, EDITOR_ROLE)
      );

    const createEmptyGroup = (): Promise<string> =>
      withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        const group = await createUserGroup(tx, TENANT, ADMIN_USER, {
          groupCode: "empty",
          groupName: "Empty",
          description: null
        });
        return group.id;
      });

    const roleCount = async (groupId: string): Promise<number> => {
      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_access_policies
        WHERE tenant_id = ${TENANT} AND user_group_id = ${groupId}
      `) as { n: number }[];
      return rows[0]!.n;
    };

    test("a member cannot grant a role to their own group", async () => {
      const groupId = await createEmptyGroup();
      await addMember(ADMIN_USER, groupId, MEMBER_USER);

      await expect(grant(MEMBER_USER, groupId)).rejects.toBeInstanceOf(
        SelfAssignmentError
      );
      expect(await roleCount(groupId)).toBe(0);
    });

    test("a non-member can grant the same role to that group", async () => {
      const groupId = await createEmptyGroup();
      await addMember(ADMIN_USER, groupId, MEMBER_USER);

      await grant(ADMIN_USER, groupId);
      expect(await roleCount(groupId)).toBe(1);
    });

    test("the refusal holds for a directory-managed group", async () => {
      const groupId = await createEmptyGroup();
      await addMember(ADMIN_USER, groupId, MEMBER_USER);
      await getAdminSql()`
        UPDATE awcms_user_groups
        SET source = 'scim', external_id = 'idp-empty'
        WHERE tenant_id = ${TENANT} AND id = ${groupId}
      `;

      await expect(grant(MEMBER_USER, groupId)).rejects.toBeInstanceOf(
        SelfAssignmentError
      );
      expect(await roleCount(groupId)).toBe(0);
    });

    test("you cannot add yourself to a group that holds a role", async () => {
      const groupId = await seedGroupGrant();

      await expect(
        addMember(OUTSIDER, groupId, OUTSIDER)
      ).rejects.toBeInstanceOf(SelfAssignmentError);

      const rows = (await getAdminSql()`
        SELECT 1 FROM awcms_user_group_members
        WHERE tenant_id = ${TENANT} AND user_group_id = ${groupId}
          AND tenant_user_id = ${OUTSIDER}
      `) as unknown[];
      expect(rows).toHaveLength(0);
    });

    test("you can add yourself to a group that holds no role, and another person to one that does", async () => {
      const emptyId = await createEmptyGroup();
      expect((await addMember(OUTSIDER, emptyId, OUTSIDER)).added).toBe(true);

      const heldId = await seedGroupGrant();
      expect((await addMember(ADMIN_USER, heldId, OUTSIDER)).added).toBe(true);
    });

    // The held-roles predicate is deliberately NOT `activeRoleGrants`: it
    // ignores effective_from and the role's soft-delete, so these refuse.
    const policyUpdate = (groupId: string, set: "role" | string) =>
      set === "role"
        ? getAdminSql()`UPDATE awcms_roles SET deleted_at = now() WHERE tenant_id = ${TENANT} AND id = ${EDITOR_ROLE}`
        : getAdminSql().unsafe(
            `UPDATE awcms_access_policies SET ${set} WHERE tenant_id = '${TENANT}' AND user_group_id = '${groupId}'`
          );

    test("a grant on a soft-deleted role still blocks a self-add, and so after restore", async () => {
      const groupId = await seedGroupGrant();
      await policyUpdate(groupId, "role");

      await expect(
        addMember(OUTSIDER, groupId, OUTSIDER)
      ).rejects.toBeInstanceOf(SelfAssignmentError);

      await getAdminSql()`UPDATE awcms_roles SET deleted_at = NULL WHERE tenant_id = ${TENANT} AND id = ${EDITOR_ROLE}`;
      await expect(
        addMember(OUTSIDER, groupId, OUTSIDER)
      ).rejects.toBeInstanceOf(SelfAssignmentError);
    });

    test("an elapsed grant does not block; a not-yet-effective one does", async () => {
      const groupId = await seedGroupGrant();
      await policyUpdate(
        groupId,
        "effective_from = now() - interval '2 days', effective_to = now() - interval '1 day'"
      );
      expect((await addMember(OUTSIDER, groupId, OUTSIDER)).added).toBe(true);

      const futureId = await seedGroupGrantNamed("future");
      await policyUpdate(futureId, "effective_from = now() + interval '1 day'");
      await expect(
        addMember(ADMIN_USER, futureId, ADMIN_USER)
      ).rejects.toBeInstanceOf(SelfAssignmentError);
    });

    test("a scope-confined grant still blocks a self-add", async () => {
      const groupId = await seedGroupGrant();
      await policyUpdate(
        groupId,
        "scope_type = 'business_unit', scope_id = gen_random_uuid()"
      );
      await expect(
        addMember(OUTSIDER, groupId, OUTSIDER)
      ).rejects.toBeInstanceOf(SelfAssignmentError);
    });

    test("a self-add to a soft-deleted group answers not-found, not 409", async () => {
      const groupId = await seedGroupGrant();
      await getAdminSql()`UPDATE awcms_user_groups SET deleted_at = now() WHERE tenant_id = ${TENANT} AND id = ${groupId}`;
      await expect(
        addMember(OUTSIDER, groupId, OUTSIDER)
      ).rejects.toBeInstanceOf(GroupMembershipTargetNotFoundError);
    });

    /**
     * Two real transactions on two connections. Without the group row lock
     * both checks pass under READ COMMITTED and the caller ends up holding the
     * role through the group. With it, the second waits for the first to
     * commit and is then refused.
     */
    const settledWithin = async (
      promise: Promise<unknown>,
      ms: number
    ): Promise<boolean> => {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true)
      );
      await new Promise((resolve) => setTimeout(resolve, ms));
      return settled;
    };

    test("race: a grant in flight blocks the self-add, which is then refused", async () => {
      const groupId = await createEmptyGroup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let granted!: () => void;
      const grantDone = new Promise<void>((resolve) => (granted = resolve));

      const first = withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        await assignRoleToGroup(tx, TENANT, ADMIN_USER, groupId, EDITOR_ROLE);
        granted();
        await gate; // hold the transaction open, uncommitted
      });
      await grantDone;

      const second = addMember(ADMIN_USER, groupId, ADMIN_USER);
      const secondResult = second.then(
        () => "added",
        (error: unknown) => error
      );
      expect(await settledWithin(secondResult, 600)).toBe(false);

      release();
      await first;
      expect(await secondResult).toBeInstanceOf(SelfAssignmentError);
      expect(await roleCount(groupId)).toBe(1);
    });

    test("race: a self-add in flight blocks the grant, which is then refused", async () => {
      const groupId = await createEmptyGroup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let added!: () => void;
      const addDone = new Promise<void>((resolve) => (added = resolve));

      const first = withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        await addUserGroupMember(tx, TENANT, ADMIN_USER, {
          userGroupId: groupId,
          tenantUserId: ADMIN_USER
        });
        added();
        await gate;
      });
      await addDone;

      const second = grant(ADMIN_USER, groupId);
      const secondResult = second.then(
        () => "granted",
        (error: unknown) => error
      );
      expect(await settledWithin(secondResult, 600)).toBe(false);

      release();
      await first;
      expect(await secondResult).toBeInstanceOf(SelfAssignmentError);
      expect(await roleCount(groupId)).toBe(0);
    });

    test("a revoked role no longer blocks a self-add", async () => {
      const groupId = await seedGroupGrant();
      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        unassignRoleFromGroup(tx, TENANT, ADMIN_USER, groupId, EDITOR_ROLE)
      );

      expect((await addMember(OUTSIDER, groupId, OUTSIDER)).added).toBe(true);
    });
  });

  test("the XOR is enforced by the database, not only by validation", async () => {
    // A row naming both subjects, or neither, must be impossible even for a
    // caller that bypasses the API — the constraint is what replaced the NOT
    // NULL that used to make it unrepresentable.
    const admin = getAdminSql();
    let bothRejected = false;
    let neitherRejected = false;

    try {
      await admin`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, user_group_id, role_id, scope_type, scope_id)
        VALUES (${TENANT}, 'tenant_user', ${MEMBER_USER},
                ${await seedGroupGrant()}, ${EDITOR_ROLE}, 'tenant', ${TENANT})
      `;
    } catch {
      bothRejected = true;
    }

    try {
      await admin`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, role_id, scope_type, scope_id)
        VALUES (${TENANT}, 'user_group', ${EDITOR_ROLE}, 'tenant', ${TENANT})
      `;
    } catch {
      neitherRejected = true;
    }

    expect(bothRejected).toBe(true);
    expect(neitherRejected).toBe(true);
  });
});
