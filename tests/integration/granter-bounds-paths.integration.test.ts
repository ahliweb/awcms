/**
 * The bound on a role grant (ADR-0191 section 1, step 3b), against a real
 * PostgreSQL: the paths added after step 3a. Adding ANOTHER person to a group
 * that holds roles (1c), invitation creation (1e) and registration approval
 * (1g) and role restore (ADR-0191 amendment 1), each in `report`, `enforce` and `off`, plus the unswitched self-add
 * refusal. Delegated-grant approval (1f) is wired in its route and pinned by
 * `tests/granter-bounds.test.ts`; the helper it calls is covered by
 * `granter-bounds.integration.test.ts`.
 *
 * Refusals come back as a thrown error (membership) or an outcome (invitation,
 * approval); either way the caller commits the transaction, so the audit row
 * written before the refusal persists. `attempt` mirrors that.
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
import { RoleNotWithinHoldingsError } from "../../src/modules/identity-access/application/granter-bounds";
import { restoreRole } from "../../src/modules/identity-access/application/role-admin";
import {
  createInvitation,
  resendInvitation
} from "../../src/modules/identity-access/application/invitation-admin";
import { approveRegistrationRequest } from "../../src/modules/identity-access/application/self-registration";
import {
  SelfAssignmentError,
  assignRole,
  assignRoleToGroup
} from "../../src/modules/identity-access/application/user-admin";
import { addUserGroupMember } from "../../src/modules/identity-access/application/user-group-admin";
import type { AuthNotificationPort } from "../../src/modules/_shared/ports/auth-notification-port";

const TENANT = "f8888888-8888-4888-8888-888888888888";
const id = (n: number) =>
  `f8000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const HOLDER = id(1); // holds K1, K2 tenant-wide
const OWNER = id(2); // holds the system owner role
const TARGET = id(3);
const MEMBER = id(4); // already in the big group

const ROLE_HOLDER = id(11);
const ROLE_OWNER = id(12);
const ROLE_SMALL = id(13); // {K1}
const ROLE_BIG = id(14); // {K1, K2, K3}

const GROUP_SMALL = id(21); // holds ROLE_SMALL
const GROUP_BIG = id(22); // holds ROLE_BIG
const GROUP_EMPTY = id(23); // holds no role

let K: string[] = [];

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

async function seedGroup(
  groupId: string,
  code: string,
  roleId: string | null
): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name)
    VALUES (${groupId}, ${TENANT}, ${code}, ${code})
  `;

  if (roleId !== null) {
    await admin`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
      VALUES (${TENANT}, 'user_group', ${groupId}, ${roleId}, 'tenant', ${TENANT})
    `;
  }
}

async function seedFixtures(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'bound-paths', 'Bound Paths', 'active')
  `;

  for (const [userId, label] of [
    [HOLDER, "holder"],
    [OWNER, "owner"],
    [TARGET, "target"],
    [MEMBER, "member"]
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
  await seedRole(ROLE_OWNER, "owner", [], true);
  await seedRole(ROLE_SMALL, "small", [K[0]!]);
  await seedRole(ROLE_BIG, "big", [K[0]!, K[1]!, K[2]!]);

  for (const [user, role] of [
    [HOLDER, ROLE_HOLDER],
    [OWNER, ROLE_OWNER]
  ] as const) {
    await admin`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${TENANT}, 'tenant_user', ${user}, ${role}, 'tenant', ${TENANT})
    `;
  }

  await seedGroup(GROUP_SMALL, "small-group", ROLE_SMALL);
  await seedGroup(GROUP_BIG, "big-group", ROLE_BIG);
  await seedGroup(GROUP_EMPTY, "empty-group", null);

  await admin`
    INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
    VALUES (${TENANT}, ${GROUP_BIG}, ${MEMBER})
  `;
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

async function isMember(groupId: string, userId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_user_group_members
    WHERE tenant_id = ${TENANT} AND user_group_id = ${groupId}
      AND tenant_user_id = ${userId}
  `) as unknown[];

  return rows.length > 0;
}

/** Adds a member the way the route does: the refusal is caught INSIDE the transaction. */
async function addMember(
  actor: string,
  groupId: string,
  userId: string
): Promise<"added" | "unchanged" | "refused"> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    try {
      const result = await addUserGroupMember(tx, TENANT, actor, {
        userGroupId: groupId,
        tenantUserId: userId
      });

      return result.added ? ("added" as const) : ("unchanged" as const);
    } catch (error) {
      if (error instanceof RoleNotWithinHoldingsError)
        return "refused" as const;
      throw error;
    }
  });
}

type Sent = { address: string; url: string }[];

function invitePort(sent: Sent): AuthNotificationPort {
  return {
    async enqueueAuthNotification() {
      throw new Error("an invitation addresses a raw address");
    },
    async enqueueAuthAddressNotification(_tx, request) {
      sent.push({
        address: request.recipientAddress,
        url: request.variables.invitationUrl ?? ""
      });
      return { enqueued: true };
    }
  };
}

function invite(
  inviter: string,
  roleIds: string[],
  login = "newcomer@example.test"
) {
  const sent: Sent = [];

  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    createInvitation(
      tx,
      TENANT,
      inviter,
      {
        loginIdentifier: login,
        displayName: "Newcomer",
        roleIds,
        skipEmailConfirmation: false
      },
      new Date(),
      {
        tokenTtlHours: 168,
        invitationUrlBase: "https://example.test/accept-invitation",
        notifications: invitePort(sent)
      }
    )
  );
}

async function invitationCount(): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_invitations WHERE tenant_id = ${TENANT}
  `) as { n: number }[];

  return rows[0]!.n;
}

async function seedRegistrationRequest(login: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_registration_requests (tenant_id, login_identifier, display_name)
    VALUES (${TENANT}, ${login}, 'Applicant') RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

function approve(requestId: string, reviewer: string, roleIds: string[]) {
  const port: AuthNotificationPort = {
    async enqueueAuthNotification() {
      return { enqueued: true };
    },
    async enqueueAuthAddressNotification() {
      return { enqueued: true };
    }
  };

  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    approveRegistrationRequest(tx, TENANT, requestId, reviewer, new Date(), {
      roleIds,
      notifications: port,
      resetUrlBase: "https://example.test/reset-password",
      tokenTtlMinutes: 30
    })
  );
}

async function requestStatus(requestId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT status FROM awcms_registration_requests WHERE id = ${requestId}
  `) as { status: string }[];

  return rows[0]!.status;
}

/** Restores a role the way the route does: the refusal is caught INSIDE the transaction. */
async function restore(
  actor: string,
  roleId: string
): Promise<"restored" | "not_deleted" | "refused"> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    try {
      const role = await restoreRole(tx, TENANT, actor, roleId);

      return role === null ? ("not_deleted" as const) : ("restored" as const);
    } catch (error) {
      if (error instanceof RoleNotWithinHoldingsError)
        return "refused" as const;
      throw error;
    }
  });
}

async function softDelete(roleId: string): Promise<void> {
  await getAdminSql()`UPDATE awcms_roles SET deleted_at = now() WHERE id = ${roleId}`;
}

async function roleIsDeleted(roleId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT deleted_at FROM awcms_roles WHERE id = ${roleId}
  `) as { deleted_at: Date | null }[];

  return rows[0]!.deleted_at !== null;
}

const suite = integrationEnabled ? describe : describe.skip;
const MODE = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";

suite("the bound on the remaining grant paths (ADR-0191 step 3b)", () => {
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

  describe("adding ANOTHER person to a group that holds roles", () => {
    test("enforce: a group within the holdings is joined", async () => {
      expect(await addMember(HOLDER, GROUP_SMALL, TARGET)).toBe("added");
      expect(await isMember(GROUP_SMALL, TARGET)).toBe(true);
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: a group that confers more than the holdings is refused, writes nothing, audits without keys", async () => {
      expect(await addMember(HOLDER, GROUP_BIG, TARGET)).toBe("refused");
      expect(await isMember(GROUP_BIG, TARGET)).toBe(false);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_refused");
      expect(audits[0]!.attributes.path).toBe("add_group_member");
      expect(audits[0]!.attributes.keysOverBound).toBe(1);
      expect(JSON.stringify(audits[0]!.attributes)).not.toContain(
        "blog_content"
      );
    });

    test("enforce: a group that holds no role is joined by anyone", async () => {
      expect(await addMember(HOLDER, GROUP_EMPTY, TARGET)).toBe("added");
    });

    test("enforce: the owner exception applies", async () => {
      expect(await addMember(OWNER, GROUP_BIG, TARGET)).toBe("added");
    });

    test("enforce: re-adding an existing member is an unchanged no-op, not a refusal", async () => {
      expect(await addMember(HOLDER, GROUP_BIG, MEMBER)).toBe("unchanged");
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: a role of the group that was soft-deleted does not count", async () => {
      await getAdminSql()`UPDATE awcms_roles SET deleted_at = now() WHERE id = ${ROLE_BIG}`;
      expect(await addMember(HOLDER, GROUP_BIG, TARGET)).toBe("added");
    });

    test("report: the same refusal is audited as would-refuse and the member is added", async () => {
      process.env[MODE] = "report";

      expect(await addMember(HOLDER, GROUP_BIG, TARGET)).toBe("added");
      expect(await isMember(GROUP_BIG, TARGET)).toBe(true);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_would_refuse");
    });

    test("off: no check, no audit", async () => {
      process.env[MODE] = "off";

      expect(await addMember(HOLDER, GROUP_BIG, TARGET)).toBe("added");
      expect(await boundAudits()).toEqual([]);
    });

    test("an unknown target person is still a not-found, never a bound refusal", async () => {
      await expect(addMember(HOLDER, GROUP_BIG, id(999))).rejects.toThrow();
      expect(await boundAudits()).toEqual([]);
    });

    test("the self-add of a role-holding group stays refused in every mode", async () => {
      for (const mode of ["off", "report", "enforce"]) {
        process.env[MODE] = mode;

        await expect(
          withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
            addUserGroupMember(tx, TENANT, HOLDER, {
              userGroupId: GROUP_SMALL,
              tenantUserId: HOLDER
            })
          )
        ).rejects.toBeInstanceOf(SelfAssignmentError);
        expect(await isMember(GROUP_SMALL, HOLDER)).toBe(false);
      }
    });
  });

  describe("restoring a soft-deleted role (ADR-0191 amendment 1)", () => {
    test("enforce: a restorer who holds every permission restores it", async () => {
      await softDelete(ROLE_SMALL);

      expect(await restore(HOLDER, ROLE_SMALL)).toBe("restored");
      expect(await roleIsDeleted(ROLE_SMALL)).toBe(false);
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: a restorer who lacks a permission is refused, the role stays deleted, the refusal is audited without keys", async () => {
      await softDelete(ROLE_BIG);

      expect(await restore(HOLDER, ROLE_BIG)).toBe("refused");
      expect(await roleIsDeleted(ROLE_BIG)).toBe(true);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_refused");
      expect(audits[0]!.attributes.path).toBe("restore_role");
      expect(audits[0]!.attributes.keysOverBound).toBe(1);
      expect(JSON.stringify(audits[0]!.attributes)).not.toContain(
        "blog_content"
      );
    });

    test("enforce: the soft-deleted-then-restored scenario. A member is added to the group while its role is deleted; a low-holding actor cannot restore it", async () => {
      await softDelete(ROLE_BIG);

      // While the role is deleted the group holds no LIVE role, so the add is
      // within the bound for anyone and the member gains nothing yet.
      expect(await addMember(HOLDER, GROUP_BIG, TARGET)).toBe("added");
      expect(await boundAudits()).toEqual([]);

      // Restoring would hand K3 to MEMBER and TARGET at once; HOLDER lacks K3.
      expect(await restore(HOLDER, ROLE_BIG)).toBe("refused");
      expect(await roleIsDeleted(ROLE_BIG)).toBe(true);

      // The owner can.
      expect(await restore(OWNER, ROLE_BIG)).toBe("restored");
      expect(await roleIsDeleted(ROLE_BIG)).toBe(false);
    });

    test("enforce: restoring a live or unknown role is a plain not-found with no audit row", async () => {
      expect(await restore(HOLDER, ROLE_BIG)).toBe("not_deleted");
      expect(await restore(HOLDER, id(998))).toBe("not_deleted");
      expect(await boundAudits()).toEqual([]);
    });

    test("report: audited as would-refuse and restored", async () => {
      process.env[MODE] = "report";
      await softDelete(ROLE_BIG);

      expect(await restore(HOLDER, ROLE_BIG)).toBe("restored");

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_would_refuse");
    });

    test("off: restored, no audit", async () => {
      process.env[MODE] = "off";
      await softDelete(ROLE_BIG);

      expect(await restore(HOLDER, ROLE_BIG)).toBe("restored");
      expect(await boundAudits()).toEqual([]);
    });
  });

  describe("invitation creation (bounded by the INVITER)", () => {
    test("enforce: roles within the inviter's holdings create the invitation", async () => {
      const result = await invite(HOLDER, [ROLE_SMALL]);

      expect(result.outcome).toBe("created");
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: a role over the holdings is refused, no invitation row is written, the refusal is audited", async () => {
      const result = await invite(HOLDER, [ROLE_BIG]);

      expect(result.outcome).toBe("role_not_within_holdings");
      expect(await invitationCount()).toBe(0);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_refused");
      expect(audits[0]!.attributes.path).toBe("create_invitation");
    });

    test("enforce: an already-pending invitation answers already_pending and leaves no bound row", async () => {
      expect((await invite(HOLDER, [ROLE_SMALL])).outcome).toBe("created");
      expect((await invite(HOLDER, [ROLE_BIG])).outcome).toBe(
        "already_pending"
      );
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: an invitation naming no role is never refused", async () => {
      expect((await invite(HOLDER, [])).outcome).toBe("created");
    });

    test("enforce: the owner exception applies", async () => {
      expect((await invite(OWNER, [ROLE_BIG])).outcome).toBe("created");
    });

    test("report: audited as would-refuse and created", async () => {
      process.env[MODE] = "report";

      expect((await invite(HOLDER, [ROLE_BIG])).outcome).toBe("created");

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_would_refuse");
    });

    test("off: created, no audit", async () => {
      process.env[MODE] = "off";

      expect((await invite(HOLDER, [ROLE_BIG])).outcome).toBe("created");
      expect(await boundAudits()).toEqual([]);
    });
  });

  describe("invitation resend (bounded by the RESENDER, ADR-0191 amendment 2)", () => {
    function resend(actor: string, invitationId: string) {
      return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        resendInvitation(tx, TENANT, invitationId, actor, new Date(), {
          tokenTtlHours: 168,
          invitationUrlBase: "https://example.test/accept-invitation",
          notifications: invitePort([])
        })
      );
    }

    async function seedOverBoundInvitation(): Promise<string> {
      expect((await invite(OWNER, [ROLE_BIG])).outcome).toBe("created");

      const rows = (await getAdminSql()`
        SELECT id FROM awcms_invitations WHERE tenant_id = ${TENANT}
      `) as { id: string }[];

      return rows[0]!.id;
    }

    async function resendCount(invitationId: string): Promise<number> {
      const rows = (await getAdminSql()`
        SELECT resend_count FROM awcms_invitations WHERE id = ${invitationId}
      `) as { resend_count: number }[];

      return rows[0]!.resend_count;
    }

    test("enforce: a resender holding less than the roles is refused, nothing is renewed, the refusal is audited", async () => {
      const invitationId = await seedOverBoundInvitation();

      expect((await resend(HOLDER, invitationId)).outcome).toBe(
        "role_not_within_holdings"
      );
      expect(await resendCount(invitationId)).toBe(0);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_refused");
      expect(audits[0]!.attributes.path).toBe("resend_invitation");
    });

    test("enforce: the owner may resend", async () => {
      const invitationId = await seedOverBoundInvitation();

      expect((await resend(OWNER, invitationId)).outcome).toBe("resent");
      expect(await resendCount(invitationId)).toBe(1);
    });

    test("report: audited as would-refuse and resent", async () => {
      const invitationId = await seedOverBoundInvitation();

      process.env[MODE] = "report";
      expect((await resend(HOLDER, invitationId)).outcome).toBe("resent");
      expect((await boundAudits())[0]!.action).toBe("grant_bound_would_refuse");
    });

    test("off: resent, no audit; an unknown invitation stays not_found", async () => {
      const invitationId = await seedOverBoundInvitation();

      process.env[MODE] = "off";
      expect((await resend(HOLDER, invitationId)).outcome).toBe("resent");
      expect(await boundAudits()).toEqual([]);
      expect((await resend(HOLDER, id(999))).outcome).toBe("not_found");
    });
  });

  describe("registration approval (bounded by the REVIEWER)", () => {
    test("enforce: roles within the reviewer's holdings are granted", async () => {
      const requestId = await seedRegistrationRequest("a1@example.test");
      const result = await approve(requestId, HOLDER, [ROLE_SMALL]);

      expect(result.outcome).toBe("approved");
      expect(await boundAudits()).toEqual([]);
    });

    test("enforce: a role over the holdings is refused, the request stays pending, nothing is created, the refusal is audited", async () => {
      const requestId = await seedRegistrationRequest("a2@example.test");
      const result = await approve(requestId, HOLDER, [ROLE_BIG]);

      expect(result.outcome).toBe("role_not_within_holdings");
      expect(await requestStatus(requestId)).toBe("pending");

      const identities = (await getAdminSql()`
        SELECT 1 FROM awcms_identities
        WHERE tenant_id = ${TENANT} AND login_identifier = 'a2@example.test'
      `) as unknown[];

      expect(identities).toHaveLength(0);

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_refused");
      expect(audits[0]!.attributes.path).toBe("approve_registration");
    });

    test("enforce: an approval with no role is never refused", async () => {
      const requestId = await seedRegistrationRequest("a3@example.test");

      expect((await approve(requestId, HOLDER, [])).outcome).toBe("approved");
    });

    test("enforce: the owner exception applies", async () => {
      const requestId = await seedRegistrationRequest("a4@example.test");

      expect((await approve(requestId, OWNER, [ROLE_BIG])).outcome).toBe(
        "approved"
      );
    });

    test("report: audited as would-refuse and approved", async () => {
      process.env[MODE] = "report";

      const requestId = await seedRegistrationRequest("a5@example.test");

      expect((await approve(requestId, HOLDER, [ROLE_BIG])).outcome).toBe(
        "approved"
      );

      const audits = await boundAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("grant_bound_would_refuse");
    });

    test("off: approved, no audit", async () => {
      process.env[MODE] = "off";

      const requestId = await seedRegistrationRequest("a6@example.test");

      expect((await approve(requestId, HOLDER, [ROLE_BIG])).outcome).toBe(
        "approved"
      );
      expect(await boundAudits()).toEqual([]);
    });
  });

  describe("self-assignment refusals are audited (ADR-0191 section 3)", () => {
    /**
     * Runs a refused grant the way the routes do: the refusal is caught INSIDE
     * the transaction, so it commits. Returns what the caller observed.
     */
    async function refused(
      run: (tx: Bun.TransactionSQL) => Promise<unknown>
    ): Promise<"refused" | "granted"> {
      return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        try {
          await run(tx);

          return "granted" as const;
        } catch (error) {
          if (error instanceof SelfAssignmentError) return "refused" as const;
          throw error;
        }
      });
    }

    async function selfAssignAudits(): Promise<
      Array<{
        severity: string;
        actor_tenant_user_id: string;
        resource_type: string;
        resource_id: string;
        message: string;
        attributes: any;
      }>
    > {
      return (await getAdminSql()`
        SELECT severity, actor_tenant_user_id, resource_type, resource_id,
               message, attributes
        FROM awcms_audit_events
        WHERE tenant_id = ${TENANT} AND action = 'grant_self_assign_refused'
        ORDER BY created_at
      `) as Array<any>;
    }

    async function policyCount(): Promise<number> {
      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_access_policies
        WHERE tenant_id = ${TENANT}
      `) as { n: number }[];

      return rows[0]!.n;
    }

    for (const mode of ["off", "report", "enforce"]) {
      test(`${mode}: assigning a role to yourself is refused, audited once, and writes no grant`, async () => {
        process.env[MODE] = mode;

        const before = await policyCount();

        expect(
          await refused((tx) =>
            assignRole(tx, TENANT, HOLDER, HOLDER, ROLE_SMALL)
          )
        ).toBe("refused");

        const rows = await selfAssignAudits();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          severity: "warning",
          actor_tenant_user_id: HOLDER,
          resource_type: "tenant_user",
          resource_id: HOLDER,
          attributes: {
            rule: "self_assign",
            path: "assign_role",
            roleId: ROLE_SMALL
          }
        });
        expect(JSON.stringify(rows[0])).not.toContain(K[0]!);
        expect(await policyCount()).toBe(before);
        expect(await boundAudits()).toEqual([]);
      });
    }

    test("granting a role to a group the actor belongs to is refused, audited once, and writes no grant", async () => {
      await getAdminSql()`
        INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
        VALUES (${TENANT}, ${GROUP_EMPTY}, ${HOLDER})
      `;

      const before = await policyCount();

      expect(
        await refused((tx) =>
          assignRoleToGroup(tx, TENANT, HOLDER, GROUP_EMPTY, ROLE_SMALL)
        )
      ).toBe("refused");

      const rows = await selfAssignAudits();

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        severity: "warning",
        actor_tenant_user_id: HOLDER,
        resource_type: "user_group",
        resource_id: GROUP_EMPTY,
        attributes: {
          rule: "self_assign",
          path: "assign_role_to_group",
          roleId: ROLE_SMALL
        }
      });
      expect(await policyCount()).toBe(before);
    });

    test("adding yourself to a role-holding group is refused, audited once, and adds no member", async () => {
      expect(
        await refused((tx) =>
          addUserGroupMember(tx, TENANT, HOLDER, {
            userGroupId: GROUP_SMALL,
            tenantUserId: HOLDER
          })
        )
      ).toBe("refused");

      const rows = await selfAssignAudits();

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        severity: "warning",
        actor_tenant_user_id: HOLDER,
        resource_type: "user_group",
        resource_id: GROUP_SMALL,
        attributes: { rule: "self_assign", path: "add_group_member" }
      });
      expect(await isMember(GROUP_SMALL, HOLDER)).toBe(false);
    });

    test("a permitted grant writes no refusal row", async () => {
      expect(
        await refused((tx) =>
          assignRole(tx, TENANT, HOLDER, TARGET, ROLE_SMALL)
        )
      ).toBe("granted");
      expect(await selfAssignAudits()).toEqual([]);
    });
  });
});
