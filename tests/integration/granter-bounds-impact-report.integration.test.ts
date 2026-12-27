/**
 * The impact report of ADR-0191 step 4 against a real PostgreSQL: over-bound
 * audit rows, a pending invitation and an unredeemed delegated grant that
 * exceed their creator's CURRENT holdings, and a clean tenant. The report is
 * read-only, so each case also pins that it wrote nothing.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
import { revokeBusinessScopeAssignment } from "../../src/modules/identity-access/application/business-scope-assignment-service";
import {
  createDummyBusinessScopeHierarchyResolver,
  type DummyScopeNode
} from "../fixtures/example-domain-modules/modules/example-crm/business-scope-hierarchy-adapter";
import {
  buildGranterBoundsImpactReport,
  formatReport
} from "../../src/modules/identity-access/application/granter-bounds-impact-report";

const TENANT = "fa888888-8888-4888-8888-888888888888";
const PARTNER = "fa999999-9999-4999-8999-999999999999";
const CLEAN = "faaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const id = (n: number) =>
  `fa000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const HOLDER = id(1); // holds K1, K2 tenant-wide
const OWNER = id(2); // holds the system owner role
const ROLE_HOLDER = id(11);
const ROLE_OWNER = id(12);
const ROLE_SMALL = id(13); // {K1}
const ROLE_BIG = id(14); // {K1, K2, K3}
const ROLE_PLATFORM = id(15); // one platform-scoped permission
const NOGRANT = id(3); // a creator with no grant left
const GROUP_USER = id(4); // gets {K1, K2, K3} only through a group
const GROUP = id(21);
const PARENT = id(31); // office PARENT -> CHILD
const CHILD = id(32);

const HIERARCHY: DummyScopeNode[] = [
  { tenantId: TENANT, scopeType: "office", scopeId: PARENT, parent: null },
  {
    tenantId: TENANT,
    scopeType: "office",
    scopeId: CHILD,
    parent: { scopeType: "office", scopeId: PARENT }
  }
];
const hierarchyPort = createDummyBusinessScopeHierarchyResolver(HIERARCHY);

async function seedUser(userId: string, label: string): Promise<void> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${label}) RETURNING id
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

async function seedBase(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'impact-main', 'Impact Main', 'active'),
           (${PARTNER}, 'impact-prt', 'Impact Partner', 'active'),
           (${CLEAN}, 'impact-clean', 'Impact Clean', 'active')
  `;
  await seedUser(HOLDER, "holder");
  await seedUser(OWNER, "owner");
  await seedUser(NOGRANT, "nogrant");
  await seedUser(GROUP_USER, "groupuser");

  const perms = (await admin`
    SELECT id FROM awcms_permissions
    WHERE scope = 'tenant' AND module_key = 'blog_content'
    ORDER BY module_key, activity_code, action LIMIT 3
  `) as { id: string }[];
  const K = perms.map((row) => row.id);

  expect(K).toHaveLength(3);

  await seedRole(ROLE_HOLDER, "holder", [K[0]!, K[1]!]);
  await seedRole(ROLE_OWNER, "owner", [], true);
  await seedRole(ROLE_SMALL, "small", [K[0]!]);
  await seedRole(ROLE_BIG, "big", [K[0]!, K[1]!, K[2]!]);

  const platform = (await admin`
    SELECT id FROM awcms_permissions WHERE scope = 'platform' LIMIT 1
  `) as { id: string }[];

  expect(platform).toHaveLength(1);
  await seedRole(ROLE_PLATFORM, "platformrole", [platform[0]!.id]);

  await admin`
    INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name)
    VALUES (${GROUP}, ${TENANT}, 'big-group', 'big-group')
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, 'user_group', ${GROUP}, ${ROLE_BIG}, 'tenant', ${TENANT})
  `;
  await admin`
    INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
    VALUES (${TENANT}, ${GROUP}, ${GROUP_USER})
  `;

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
}

async function seedInvitation(
  creator: string,
  roleId: string,
  login: string,
  options: { status?: string; expired?: boolean } = {}
): Promise<string> {
  const admin = getAdminSql();
  const rows = (await admin`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, status,
       invited_by_tenant_user_id, issued_at, expires_at,
       revoked_at)
    VALUES (${TENANT}, ${login}, 'Invitee', ${`hash-${login}`},
            ${options.status ?? "pending"}, ${creator},
            now() - interval '2 days',
            ${new Date(Date.now() + (options.expired ? -86_400_000 : 5 * 86_400_000))},
            ${options.status === "revoked" ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_invitation_policies
      (tenant_id, invitation_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, ${rows[0]!.id}, ${roleId}, 'tenant', ${TENANT})
  `;

  return rows[0]!.id;
}

async function seedDelegated(
  creator: string,
  roleId: string,
  options: { expired?: boolean; revoked?: boolean } = {}
): Promise<string> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_partners
      (tenant_id, partner_tenant_id, partner_code, display_name)
    VALUES (${TENANT}, ${PARTNER}, 'impact-p', 'Impact Partner')
    ON CONFLICT DO NOTHING
  `;
  await admin`
    INSERT INTO awcms_partner_managed_tenants
      (tenant_id, partner_tenant_id, engaged_by_tenant_user_id)
    VALUES (${TENANT}, ${PARTNER}, ${creator})
    ON CONFLICT DO NOTHING
  `;

  const rows = (await admin`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, access_code_hash, created_at, expires_at, revoked_at)
    VALUES (${TENANT}, ${PARTNER}, ${roleId}, ${creator}, 'incident 4711',
            ${`code-${roleId}-${creator}-${options.expired}-${options.revoked}`},
            ${new Date(Date.now() - (options.expired ? 10 : 0.04) * 86_400_000)},
            ${new Date(Date.now() + (options.expired ? -86_400_000 : 7 * 86_400_000))},
            ${options.revoked ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedAudit(
  action: string,
  actor: string,
  path: string,
  over: number
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_audit_events
      (tenant_id, actor_tenant_user_id, module_key, action, resource_type,
       severity, message, attributes)
    VALUES (${TENANT}, ${actor}, 'identity_access', ${action}, 'tenant_user',
            'warning', 'seeded',
            ${{ path, keysOverBound: over }}::jsonb)
  `;
}

function report(
  tenantId: string,
  mode: "off" | "report" | "enforce" = "report",
  maxExamined?: number
) {
  return withTenantOrThrow(
    getRuntimeSql(),
    tenantId,
    (tx) =>
      buildGranterBoundsImpactReport(
        tx,
        tenantId,
        new Date(),
        30,
        mode,
        maxExamined,
        hierarchyPort
      ),
    { workClass: "maintenance" }
  );
}

async function seedScopeAssignment(
  granter: string,
  roleId: string | null,
  options: { status?: string; ended?: boolean } = {}
): Promise<string> {
  const revoked = options.status === "revoked";
  const rows = (await getAdminSql()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, role_id, scope_type, scope_id,
       effective_from, effective_to, granted_by_tenant_user_id, status,
       revoked_at, revoked_by_tenant_user_id, revoke_reason)
    VALUES (${TENANT}, ${NOGRANT}, ${roleId}, 'office', ${CHILD},
            now() - interval '9 days',
            ${options.ended ? new Date(Date.now() - 86_400_000) : null},
            ${granter}, ${options.status ?? "active"},
            ${revoked ? new Date() : null}, ${revoked ? granter : null},
            ${revoked ? "ended" : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function rowCounts(): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT count(*) FROM awcms_audit_events) AS a,
      (SELECT count(*) FROM awcms_invitations) AS i,
      (SELECT count(*) FROM awcms_delegated_access_grants) AS d,
      (SELECT count(*) FROM awcms_access_policies) AS p
  `) as Array<Record<string, unknown>>;

  return JSON.stringify(rows[0]);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the granter-bounds impact report (ADR-0191 step 4)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedBase();
  });

  test("lists over-bound assigners, over-holdings pending artifacts, and says not yet", async () => {
    await seedAudit("grant_bound_would_refuse", HOLDER, "assign_role", 1);
    await seedAudit("grant_bound_would_refuse", HOLDER, "create_invitation", 2);
    await seedInvitation(HOLDER, ROLE_BIG, "over@example.test");
    const delegatedId = await seedDelegated(HOLDER, ROLE_BIG);
    const before = await rowCounts();

    const result = await report(TENANT);

    expect(result.recent.wouldRefuseAttempts).toBe(2);
    expect(result.recent.assigners).toBe(1);
    expect(result.recent.items[0]).toMatchObject({
      assigner: HOLDER.slice(0, 8),
      attempts: 2,
      maxKeysOverBound: 2
    });
    expect(result.pendingInvitations).toMatchObject({
      pending: 1,
      overBound: 1
    });
    expect(result.pendingInvitations.items[0]).toMatchObject({
      creator: HOLDER.slice(0, 8),
      roles: 1,
      keysOverBound: 1
    });
    expect(result.unredeemedDelegatedGrants).toMatchObject({
      pending: 1,
      overBound: 1
    });
    expect(result.unredeemedDelegatedGrants.items[0]!.id).toBe(
      delegatedId.slice(0, 8)
    );
    expect(result.verdict.ready).toBe(false);
    expect(formatReport(result).join("\n")).toContain("not yet safe");
    expect(JSON.stringify(result)).not.toContain(HOLDER);
    expect(await rowCounts()).toBe(before);
  });

  test("within holdings, an owner's, group-derived, expired or revoked delegated: not flagged", async () => {
    await seedInvitation(HOLDER, ROLE_SMALL, "within@example.test");
    await seedInvitation(OWNER, ROLE_BIG, "owner@example.test");
    await seedInvitation(GROUP_USER, ROLE_BIG, "group@example.test");
    await seedInvitation(HOLDER, ROLE_BIG, "revoked@example.test", {
      status: "revoked"
    });
    await seedDelegated(HOLDER, ROLE_BIG, { expired: true });
    await seedDelegated(OWNER, ROLE_BIG, { revoked: true });

    const result = await report(TENANT);

    expect(result.pendingInvitations.pending).toBe(3);
    expect(result.pendingInvitations.overBound).toBe(0);
    expect(result.unredeemedDelegatedGrants.pending).toBe(0);
    expect(result.verdict.ready).toBe(true);
  });

  test("an expired but still pending invitation is flagged, counted separately and blocks the verdict", async () => {
    await seedInvitation(HOLDER, ROLE_BIG, "expired@example.test", {
      expired: true
    });

    const result = await report(TENANT);

    expect(result.pendingInvitations).toMatchObject({
      pending: 1,
      overBound: 1,
      overBoundExpired: 1
    });
    expect(result.pendingInvitations.items[0]!.expired).toBe(true);
    expect(result.verdict.ready).toBe(false);
    expect(formatReport(result).join("\n")).toContain("expired");
  });

  test("a creator with no grant left is flagged; an owner is flagged only for a platform-scoped role", async () => {
    await seedInvitation(NOGRANT, ROLE_SMALL, "nogrant@example.test");
    await seedInvitation(OWNER, ROLE_PLATFORM, "platform@example.test");

    const result = await report(TENANT);

    expect(result.pendingInvitations.overBound).toBe(2);
  });

  test("the cap leaves the rest unexamined and blocks the verdict", async () => {
    for (let n = 0; n < 3; n += 1) {
      await seedInvitation(OWNER, ROLE_SMALL, `cap${n}@example.test`);
    }

    const result = await report(TENANT, "report", 2);

    expect(result.pendingInvitations).toMatchObject({
      pending: 3,
      notExamined: 1,
      overBound: 0
    });
    expect(result.verdict.ready).toBe(false);
  });

  test("mode off is never ready, and the earliest would-refuse time is reported", async () => {
    expect((await report(TENANT, "off")).verdict.ready).toBe(false);

    await seedAudit("grant_bound_would_refuse", HOLDER, "assign_role", 1);

    const result = await report(TENANT);

    expect(result.recent.earliestWouldRefuseAt).not.toBeNull();
  });

  test("active scope assignments over their granter's holdings are listed and do not change the verdict", async () => {
    const over = await seedScopeAssignment(HOLDER, ROLE_BIG);

    await seedScopeAssignment(HOLDER, ROLE_SMALL);
    await seedScopeAssignment(OWNER, ROLE_BIG);
    await seedScopeAssignment(HOLDER, null);
    await seedScopeAssignment(HOLDER, ROLE_BIG, { status: "revoked" });
    await seedScopeAssignment(HOLDER, ROLE_BIG, { ended: true });

    const before = await rowCounts();
    const result = await report(TENANT);

    expect(result.activeScopeAssignments).toEqual({
      withRole: 3,
      overBound: 1,
      notExamined: 0,
      items: [
        {
          id: over.slice(0, 8),
          granter: HOLDER.slice(0, 8),
          scopeType: "office",
          keysOverBound: 1
        }
      ]
    });
    expect(result.verdict).toEqual({ ready: true, reasons: [] });
    expect(JSON.stringify(result)).not.toContain(CHILD);
    expect(await rowCounts()).toBe(before);

    // The cap leaves the rest unexamined, and that does not block either.
    const capped = await report(TENANT, "report", 1);

    expect(capped.activeScopeAssignments).toMatchObject({
      withRole: 3,
      notExamined: 2
    });
    expect(capped.verdict.ready).toBe(true);
  });

  test("counts the people with a live confinement, those the rule protects, and the people who can end such a one", async () => {
    const empty = { people: 0, withSoleLongest: 0, canEndLast: 0 };
    const counted = async () => (await report(TENANT)).liveConfinements;

    expect(await counted()).toEqual(empty);

    const admin = getAdminSql();
    const role = (await admin`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${TENANT}, 'revoker', 'revoker') RETURNING id
    `) as { id: string }[];

    await admin`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
      WHERE module_key = 'identity_access'
        AND activity_code = 'business_scope_assignments' AND action = 'revoke'
    `;
    for (const person of [HOLDER, OWNER]) {
      await admin`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
        VALUES (${TENANT}, 'tenant_user', ${person}, ${role[0]!.id}, 'tenant', ${TENANT})
      `;
    }
    expect(await counted()).toEqual({ ...empty, canEndLast: 2 });

    const confine = (
      person: string,
      status = "active",
      from = "-2 days",
      to: string | null = null
    ) => admin`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
         effective_to, granted_by_tenant_user_id, status)
      VALUES (${TENANT}, ${person}, 'office', ${CHILD},
              now() + ${from}::interval, now() + ${to}::interval,
              ${OWNER}, ${status})
    `;

    // Ended or expired ones confine nobody; one that has not started does.
    await confine(HOLDER, "active", "-2 days", "-1 day");
    await confine(HOLDER, "expired", "-2 days", "-1 day");
    expect(await counted()).toEqual({ ...empty, canEndLast: 2 });
    await confine(HOLDER, "active", "1 day");
    expect(await counted()).toEqual({
      people: 1,
      withSoleLongest: 1,
      canEndLast: 1
    });
    // One that ends earlier changes nothing; one that ends no earlier does.
    await confine(HOLDER, "active", "-2 days", "5 days");
    expect(await counted()).toEqual({
      people: 1,
      withSoleLongest: 1,
      canEndLast: 1
    });
    await confine(HOLDER);
    expect(await counted()).toEqual({
      people: 1,
      withSoleLongest: 0,
      canEndLast: 1
    });

    // The owner may, confined or not.
    await confine(OWNER);
    expect(await counted()).toEqual({
      people: 2,
      withSoleLongest: 1,
      canEndLast: 1
    });

    // A person who cannot sign in cannot end one either.
    for (const status of ["inactive", "locked"]) {
      await admin`
        UPDATE awcms_identities SET status = ${status}
        WHERE id = (SELECT identity_id FROM awcms_tenant_users WHERE id = ${OWNER})
      `;
      expect(await counted()).toEqual({
        people: 2,
        withSoleLongest: 1,
        canEndLast: 0
      });
    }
    await admin`
      UPDATE awcms_identities SET status = 'active'
      WHERE id = (SELECT identity_id FROM awcms_tenant_users WHERE id = ${OWNER})
    `;
    expect(await counted()).toEqual({
      people: 2,
      withSoleLongest: 1,
      canEndLast: 1
    });
    await admin`
      UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${OWNER}
    `;

    const result = await report(TENANT);

    expect(result.liveConfinements).toEqual({
      people: 2,
      withSoleLongest: 1,
      canEndLast: 0
    });
    expect(result.verdict).toEqual({ ready: true, reasons: [] });
  });

  test("a revocation that would be refused changes the verdict", async () => {
    // HOLDER holds no revoke key at all, so this person counts as confined.
    const last = await seedScopeAssignment(OWNER, null);

    expect((await report(TENANT)).verdict.ready).toBe(true);

    const previous = process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;

    process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = "report";
    try {
      const result = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        revokeBusinessScopeAssignment(tx, TENANT, HOLDER, last, {
          revokeReason: "done"
        })
      );

      expect(result.ok).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE;
      } else {
        process.env.IDENTITY_ACCESS_GRANTER_BOUND_MODE = previous;
      }
    }

    const after = await report(TENANT);

    expect(after.recent).toMatchObject({
      wouldRefuseAttempts: 1,
      assigners: 1
    });
    expect(after.recent.items[0]).toMatchObject({
      assigner: HOLDER.slice(0, 8),
      attempts: 1,
      maxKeysOverBound: 0
    });
    expect(after.verdict.ready).toBe(false);
    expect(formatReport(after).join("\n")).toContain("revoke_business_scope");
  });

  test("a scope assignment is judged at its scope: a scoped grant of the granter at an ancestor counts", async () => {
    await seedScopeAssignment(HOLDER, ROLE_BIG);
    await getAdminSql()`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${TENANT}, 'tenant_user', ${HOLDER}, ${ROLE_BIG}, 'office', ${PARENT})
    `;

    expect((await report(TENANT)).activeScopeAssignments).toMatchObject({
      withRole: 1,
      overBound: 0
    });

    // The same scoped grant does not cover a tenant-wide artifact.
    await seedInvitation(HOLDER, ROLE_BIG, "scoped@example.test");
    expect((await report(TENANT)).pendingInvitations.overBound).toBe(1);
  });

  test("a clean tenant is ready, and another tenant's rows never leak in", async () => {
    await seedAudit("grant_bound_would_refuse", HOLDER, "assign_role", 1);
    await seedInvitation(HOLDER, ROLE_BIG, "over@example.test");

    const result = await report(CLEAN);

    expect(result.recent.wouldRefuseAttempts).toBe(0);
    expect(result.pendingInvitations.pending).toBe(0);
    expect(result.unredeemedDelegatedGrants.pending).toBe(0);
    expect(result.verdict).toEqual({ ready: true, reasons: [] });
    expect(formatReport(result).join("\n")).toContain(
      "enforce may be switched on"
    );
  });
});
