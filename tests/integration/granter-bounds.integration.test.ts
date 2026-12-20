/**
 * The bound on a role grant (ADR-0191 section 1, step 3a), against a real
 * PostgreSQL: the three call sites (`assignRole`, `assignRoleToGroup`,
 * `grantPermissionToRole`) in `report` and `enforce`, the owner exception, the
 * tenant-wide-only rule, group-derived holdings, and the row lock.
 *
 * A refusal throws; the routes catch it INSIDE `withTenant` so the audit row
 * written just before the throw commits. `attempt` below does the same.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
  afterEach,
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
import { listRolesPage } from "../../src/modules/identity-access/application/access-directory";
import { RoleNotWithinHoldingsError } from "../../src/modules/identity-access/application/granter-bounds";
import { grantPermissionToRole } from "../../src/modules/identity-access/application/role-admin";
import { assertRolesWithinGranterBounds } from "../../src/modules/identity-access/application/granter-bounds";
import {
  assignRole,
  assignRoleToGroup
} from "../../src/modules/identity-access/application/user-admin";
import {
  addUserGroupMember,
  createUserGroup
} from "../../src/modules/identity-access/application/user-group-admin";

const TENANT = "f7777777-7777-4777-8777-777777777777";
const id = (n: number) =>
  `f7000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const HOLDER = id(1); // holds K1, K2 directly
const SCOPED = id(2); // holds K3 only inside an office scope
const VIA_GROUP = id(3); // holds K1, K2 only through a group
const OWNER = id(4); // holds the system owner role
const TARGET_A = id(5);
const TARGET_B = id(6);
const TARGET_C = id(7);

const ROLE_HOLDER = id(11);
const ROLE_SCOPED = id(12);
const ROLE_GROUP = id(13);
const ROLE_OWNER = id(14);
const ROLE_SMALL = id(15); // {K1}
const ROLE_EQUAL = id(16); // {K1, K2}
const ROLE_BIG = id(17); // {K1, K2, K3}
const ROLE_K3 = id(18); // {K3}
const ROLE_EMPTY = id(19); // custom role with no permissions yet

let K: string[] = []; // permission ids K1..K3

async function seedUser(userId: string, label: string): Promise<void> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${`Display ${label}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${userId}, ${TENANT}, ${identity[0]!.id})
  `;
}

async function seedRole(
  roleId: string,
  code: string,
  permissionIds: string[],
  isSystem = false
): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, is_system)
    VALUES (${roleId}, ${TENANT}, ${code}, ${code}, ${isSystem})
  `;

  for (const permissionId of permissionIds) {
    await admin`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${TENANT}, ${roleId}, ${permissionId})
    `;
  }
}

async function seedFixtures(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'bound-tenant', 'Bound Tenant')
  `;

  for (const [userId, label] of [
    [HOLDER, "holder"],
    [SCOPED, "scoped"],
    [VIA_GROUP, "viagroup"],
    [OWNER, "owner"],
    [TARGET_A, "targeta"],
    [TARGET_B, "targetb"],
    [TARGET_C, "targetc"]
  ] as const) {
    await seedUser(userId, label);
  }

  const perms = (await admin`
    SELECT id FROM awcms_permissions
    WHERE scope = 'tenant' AND module_key = 'blog_content'
    ORDER BY module_key, activity_code, action LIMIT 3
  `) as { id: string }[];

  K = perms.map((row) => row.id);
  expect(K).toHaveLength(3);

  await seedRole(ROLE_HOLDER, "holder", [K[0]!, K[1]!]);
  await seedRole(ROLE_SCOPED, "scoped", [K[2]!]);
  await seedRole(ROLE_GROUP, "grouped", [K[0]!, K[1]!]);
  await seedRole(ROLE_OWNER, "owner", [], true);
  await seedRole(ROLE_SMALL, "small", [K[0]!]);
  await seedRole(ROLE_EQUAL, "equal", [K[0]!, K[1]!]);
  await seedRole(ROLE_BIG, "big", [K[0]!, K[1]!, K[2]!]);
  await seedRole(ROLE_K3, "k3only", [K[2]!]);
  await seedRole(ROLE_EMPTY, "empty", []);

  const tenantWide = (user: string, role: string) => admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, 'tenant_user', ${user}, ${role}, 'tenant', ${TENANT})
  `;

  await tenantWide(HOLDER, ROLE_HOLDER);
  await tenantWide(OWNER, ROLE_OWNER);

  // K3 held only inside one office scope: not part of the bound.
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, 'tenant_user', ${SCOPED}, ${ROLE_SCOPED}, 'office', ${id(900)})
  `;

  // K1, K2 held only through a group.
  const group = (await admin`
    INSERT INTO awcms_user_groups (tenant_id, group_code, group_name)
    VALUES (${TENANT}, 'holders', 'Holders') RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
    VALUES (${TENANT}, ${group[0]!.id}, ${VIA_GROUP})
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, 'user_group', ${group[0]!.id}, ${ROLE_GROUP}, 'tenant', ${TENANT})
  `;
}

/** Runs `fn` the way a route does: refusals are caught INSIDE the transaction. */
async function attempt(
  fn: (tx: Bun.TransactionSQL) => Promise<unknown>
): Promise<"granted" | "refused"> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    try {
      await fn(tx);
      return "granted" as const;
    } catch (error) {
      if (error instanceof RoleNotWithinHoldingsError)
        return "refused" as const;
      throw error;
    }
  });
}

async function boundAudits(): Promise<
  Array<{ action: string; attributes: any }>
> {
  return (await getAdminSql()`
    SELECT action, attributes FROM awcms_audit_events
    WHERE tenant_id = ${TENANT}
      AND action IN ('grant_bound_refused', 'grant_bound_would_refuse')
    ORDER BY created_at
  `) as Array<{ action: string; attributes: any }>;
}

async function holdsRole(userId: string, roleId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_access_policies
    WHERE tenant_id = ${TENANT} AND tenant_user_id = ${userId} AND role_id = ${roleId}
  `) as unknown[];

  return rows.length > 0;
}

const suite = integrationEnabled ? describe : describe.skip;
const MODE = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";

suite(
  "a role grant is bounded by the granter's tenant-wide holdings (ADR-0191)",
  () => {
    const previous = process.env[MODE];

    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seedFixtures();
      process.env[MODE] = "enforce";
    });

    afterEach(() => {
      if (previous === undefined) delete process.env[MODE];
      else process.env[MODE] = previous;
    });

    describe("assignRole, enforce", () => {
      test("a subset and an equal set are granted", async () => {
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, ROLE_SMALL)
          )
        ).toBe("granted");
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_B, ROLE_EQUAL)
          )
        ).toBe("granted");
        expect(await boundAudits()).toEqual([]);
      });

      test("one key over is refused, writes no grant, and the refusal is audited without keys", async () => {
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, ROLE_BIG)
          )
        ).toBe("refused");
        expect(await holdsRole(TARGET_A, ROLE_BIG)).toBe(false);

        const audits = await boundAudits();

        expect(audits).toHaveLength(1);
        expect(audits[0]!.action).toBe("grant_bound_refused");
        expect(audits[0]!.attributes.keysOverBound).toBe(1);
        expect(audits[0]!.attributes.path).toBe("assign_role");
        expect(JSON.stringify(audits[0]!.attributes)).not.toContain(
          "blog_content"
        );
      });

      test("a holding confined to one business scope is not in the bound", async () => {
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, SCOPED, TARGET_A, ROLE_K3)
          )
        ).toBe("refused");
      });

      test("a holding derived through a group is in the bound", async () => {
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, VIA_GROUP, TARGET_A, ROLE_EQUAL)
          )
        ).toBe("granted");
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, VIA_GROUP, TARGET_B, ROLE_BIG)
          )
        ).toBe("refused");
      });

      describe("holdings that do not count toward the bound", () => {
        // TARGET_C holds K3 through a grant that is not in force; assigning ROLE_K3
        // must be refused, exactly as if the granter held nothing.
        async function expectNotHeld(): Promise<void> {
          expect(
            await attempt((tx) =>
              assignRole(tx, TENANT, TARGET_C, TARGET_A, ROLE_K3)
            )
          ).toBe("refused");
        }

        test("a soft-deleted role", async () => {
          const admin = getAdminSql();

          await admin`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
          VALUES (${TENANT}, 'tenant_user', ${TARGET_C}, ${ROLE_K3}, 'tenant', ${TENANT})
        `;
          await admin`
          UPDATE awcms_roles SET deleted_at = now() WHERE id = ${ROLE_K3}
        `;
          // ROLE_K3 is soft-deleted, so grant a live twin of the same permission.
          await seedRole(id(20), "k3twin", [K[2]!]);
          expect(
            await attempt((tx) =>
              assignRole(tx, TENANT, TARGET_C, TARGET_A, id(20))
            )
          ).toBe("refused");
        });

        test("a soft-deleted group", async () => {
          const admin = getAdminSql();
          const group = (await admin`
          INSERT INTO awcms_user_groups (tenant_id, group_code, group_name, deleted_at)
          VALUES (${TENANT}, 'gone', 'Gone', now()) RETURNING id
        `) as { id: string }[];

          await admin`
          INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
          VALUES (${TENANT}, ${group[0]!.id}, ${TARGET_C})
        `;
          await admin`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
          VALUES (${TENANT}, 'user_group', ${group[0]!.id}, ${ROLE_K3}, 'tenant', ${TENANT})
        `;
          await expectNotHeld();
        });

        test("an expired grant", async () => {
          await getAdminSql()`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
             effective_from, effective_to)
          VALUES (${TENANT}, 'tenant_user', ${TARGET_C}, ${ROLE_K3}, 'tenant', ${TENANT},
                  now() - interval '2 days', now() - interval '1 day')
        `;
          await expectNotHeld();
        });

        test("a revoked grant", async () => {
          await getAdminSql()`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id, status, revoked_at)
          VALUES (${TENANT}, 'tenant_user', ${TARGET_C}, ${ROLE_K3}, 'tenant', ${TENANT}, 'revoked', now())
        `;
          await expectNotHeld();
        });
      });

      test("the owner is bounded by what a tenant role may hold, not by its own set", async () => {
        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, OWNER, TARGET_A, ROLE_BIG)
          )
        ).toBe("granted");
        expect(await holdsRole(TARGET_A, ROLE_BIG)).toBe(true);
      });
    });

    describe("assignRoleToGroup, enforce", () => {
      async function makeGroup(): Promise<string> {
        return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
          const group = await createUserGroup(tx, TENANT, OWNER, {
            groupCode: "target-group",
            groupName: "Target",
            description: null
          });
          await addUserGroupMember(tx, TENANT, OWNER, {
            userGroupId: group.id,
            tenantUserId: TARGET_C
          });

          return group.id;
        });
      }

      test("within the bound is granted, over it is refused", async () => {
        const groupId = await makeGroup();

        expect(
          await attempt((tx) =>
            assignRoleToGroup(tx, TENANT, HOLDER, groupId, ROLE_EQUAL)
          )
        ).toBe("granted");
        expect(
          await attempt((tx) =>
            assignRoleToGroup(tx, TENANT, HOLDER, groupId, ROLE_BIG)
          )
        ).toBe("refused");

        const audits = await boundAudits();

        expect(audits.map((row) => row.attributes.path)).toEqual([
          "assign_role_to_group"
        ]);
      });
    });

    describe("grantPermissionToRole, enforce", () => {
      test("a permission the granter holds is added, one it does not is refused", async () => {
        expect(
          await attempt(async (tx) => {
            const result = await grantPermissionToRole(
              tx,
              TENANT,
              HOLDER,
              ROLE_EMPTY,
              K[0]!
            );
            expect(result.outcome).toBe("granted");
          })
        ).toBe("granted");
        expect(
          await attempt((tx) =>
            grantPermissionToRole(tx, TENANT, HOLDER, ROLE_EMPTY, K[2]!)
          )
        ).toBe("refused");

        const rows = (await getAdminSql()`
        SELECT permission_id FROM awcms_role_permissions
        WHERE tenant_id = ${TENANT} AND role_id = ${ROLE_EMPTY}
      `) as { permission_id: string }[];

        expect(rows.map((row) => row.permission_id)).toEqual([K[0]!]);
      });

      test("the owner may add any permission a tenant role may hold", async () => {
        expect(
          await attempt((tx) =>
            grantPermissionToRole(tx, TENANT, OWNER, ROLE_EMPTY, K[2]!)
          )
        ).toBe("granted");
      });

      test("the target role row is locked: a role edit waits for a grant that is being checked", async () => {
        const runtime = getRuntimeSql();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let checked!: () => void;
        const checkedSignal = new Promise<void>(
          (resolve) => (checked = resolve)
        );

        // A: a grant of ROLE_EQUAL is being checked (FOR SHARE) and stays open.
        const holderA = withTenantOrThrow(runtime, TENANT, async (tx) => {
          await assertRolesWithinGranterBounds(tx, {
            tenantId: TENANT,
            granterTenantUserId: HOLDER,
            roleIds: [ROLE_EQUAL],
            path: "assign_role",
            resourceType: "tenant_user",
            resourceId: TARGET_A
          });
          checked();
          await gate;
        });

        await checkedSignal;

        // B: adding a permission to the same role needs FOR UPDATE and must wait.
        const editB = withTenantOrThrow(runtime, TENANT, async (tx) => {
          await tx`SET LOCAL lock_timeout = '400ms'`;
          await grantPermissionToRole(tx, TENANT, OWNER, ROLE_EQUAL, K[2]!);
        });

        const failure = await editB.then(
          () => null,
          (error: unknown) => error
        );

        // 55P03 = lock_not_available: the edit waited on the FOR SHARE lock.
        expect(String((failure as { errno?: unknown })?.errno)).toBe("55P03");
        release();
        await holderA;
      });
    });

    describe("the switch", () => {
      test("report grants as before and records what it would have refused", async () => {
        process.env[MODE] = "report";

        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, ROLE_BIG)
          )
        ).toBe("granted");
        expect(await holdsRole(TARGET_A, ROLE_BIG)).toBe(true);

        const audits = await boundAudits();

        expect(audits).toHaveLength(1);
        expect(audits[0]!.action).toBe("grant_bound_would_refuse");
      });

      test("unset behaves as report", async () => {
        delete process.env[MODE];

        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, ROLE_BIG)
          )
        ).toBe("granted");
        expect((await boundAudits())[0]!.action).toBe(
          "grant_bound_would_refuse"
        );
      });

      test("off checks nothing and records nothing", async () => {
        process.env[MODE] = "off";

        expect(
          await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, ROLE_BIG)
          )
        ).toBe("granted");
        expect(await boundAudits()).toEqual([]);
      });
    });

    describe("the `assignable` flag on the role list (ADR-0191 step 5)", () => {
      async function flags(actor: string): Promise<Record<string, boolean>> {
        const page = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          listRolesPage(tx, TENANT, { actorTenantUserId: actor })
        );

        return Object.fromEntries(
          page.items.map((role) => [role.roleCode, role.assignable === true])
        );
      }

      test("an actor with narrower holdings sees the broader role as not assignable", async () => {
        const result = await flags(HOLDER);

        expect(result.small).toBe(true);
        expect(result.equal).toBe(true);
        expect(result.empty).toBe(true);
        expect(result.big).toBe(false);
        expect(result.k3only).toBe(false);
      });

      test("a system role is never assignable, even to the owner", async () => {
        expect((await flags(OWNER)).owner).toBe(false);
      });

      test("the owner sees every custom role as assignable", async () => {
        const result = await flags(OWNER);

        for (const code of ["big", "k3only", "small", "equal", "empty"]) {
          expect(result[code]).toBe(true);
        }
      });

      test("a holding derived from a group counts", async () => {
        const result = await flags(VIA_GROUP);

        expect(result.equal).toBe(true);
        expect(result.big).toBe(false);
      });

      test("a holding confined to a business scope does not count", async () => {
        const result = await flags(SCOPED);

        expect(result.k3only).toBe(false);
        expect(result.empty).toBe(true);
      });

      test("the flag is the write path's answer: enforce grants exactly the flagged roles", async () => {
        const result = await flags(HOLDER);
        const roles: Array<[string, string]> = [
          ["small", ROLE_SMALL],
          ["equal", ROLE_EQUAL],
          ["big", ROLE_BIG],
          ["k3only", ROLE_K3],
          ["empty", ROLE_EMPTY]
        ];

        for (const [code, roleId] of roles) {
          const outcome = await attempt((tx) =>
            assignRole(tx, TENANT, HOLDER, TARGET_A, roleId)
          );

          expect(outcome === "granted").toBe(result[code]!);
        }
      });

      test("no actor, no flag", async () => {
        const page = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          listRolesPage(tx, TENANT)
        );

        expect(page.items.every((role) => role.assignable === undefined)).toBe(
          true
        );
      });
    });
  }
);
