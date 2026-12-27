/**
 * The bound on a business-scope assignment (ADR-0191 amendment 4, Issue #2176),
 * against a real PostgreSQL. Two rules behind the one switch
 * `IDENTITY_ACCESS_GRANTER_BOUND_MODE`:
 *
 *   - KEY rule: the role's permission keys must be within what the granter holds
 *     tenant-wide, plus what their scoped grants confer at the assigned scope or
 *     at an ancestor of it;
 *   - SCOPE rule: a granter confined to some scopes may only give away a scope
 *     they hold, or one under a scope they hold.
 *
 * `off` and `report` must never refuse or change the result; `enforce` refuses
 * and leaves nothing behind but its audit row.
 *
 * No code writes a scoped row of `awcms_access_policies` yet (ADR-0078), so the
 * tests insert those rows themselves.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
import type { SoDRuleDescriptor } from "../../src/modules/_shared/module-contract";
import { createBusinessScopeAssignment } from "../../src/modules/identity-access/application/business-scope-assignment-service";
import { RoleNotWithinHoldingsError } from "../../src/modules/identity-access/application/granter-bounds";
import { assignRole } from "../../src/modules/identity-access/application/user-admin";
import {
  createDummyBusinessScopeHierarchyResolver,
  type DummyScopeNode
} from "../fixtures/example-domain-modules/modules/example-crm/business-scope-hierarchy-adapter";

const TENANT = "f7777777-7777-4777-8777-777777777777";
const id = (n: number) =>
  `f7000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const HOLDER = id(1); // K1, K2 tenant-wide
const OWNER = id(2); // the system owner role
const TARGET = id(3);
const GROUPED = id(4); // K1, K2, K3 tenant-wide, only through a group
const SCOPED = id(5); // seeded by the test that needs it

const ROLE_HOLDER = id(11); // {K1, K2}
const ROLE_OWNER = id(12);
const ROLE_SMALL = id(13); // {K1}
const ROLE_BIG = id(14); // {K1, K2, K3}
const ROLE_EXTRA = id(15); // {K3}
const ROLE_PLATFORM = id(16); // one platform-scoped key
const ROLE_EXCLUDED = id(17); // a key the seeded owner role does not carry
const ROLE_ASSIGNER = id(18); // the key that lets a person assign a scope

const GROUP_BIG = id(21);
const GROUP_SCOPED = id(22);

// PARENT -> A -> A_CHILD, and B is a sibling of A.
const PARENT = "f7aaaaaa-0000-4000-8000-00000000000f";
const A = "f7aaaaaa-0000-4000-8000-0000000000aa";
const A_CHILD = "f7aaaaaa-0000-4000-8000-0000000000ac";
const B = "f7aaaaaa-0000-4000-8000-0000000000bb";

const node = (scopeId: string, parent: string | null): DummyScopeNode => ({
  tenantId: TENANT,
  scopeType: "office",
  scopeId,
  parent: parent === null ? null : { scopeType: "office", scopeId: parent }
});
const hierarchyPort = createDummyBusinessScopeHierarchyResolver([
  node(PARENT, null),
  node(A, PARENT),
  node(A_CHILD, A),
  node(B, PARENT),
  // The real office adapter accepts an upper-case uuid too.
  node(A.toUpperCase(), PARENT)
]);

const MODE = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";
const DAY = 86_400_000;

let K: Array<{ id: string; key: string }> = [];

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

type GrantWindow = { from?: Date; to?: Date | null };

/** A role grant of a person at `scopeId`; `TENANT` makes it tenant-wide. */
async function seedGrant(
  userId: string,
  roleId: string,
  scopeId: string,
  window: GrantWindow = {}
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
       effective_from, effective_to)
    VALUES (${TENANT}, 'tenant_user', ${userId}, ${roleId},
            ${scopeId === TENANT ? "tenant" : "office"}, ${scopeId},
            ${window.from ?? new Date(Date.now() - 10 * DAY)},
            ${window.to ?? null})
  `;
}

async function seedGroupGrant(
  groupId: string,
  code: string,
  roleId: string,
  scopeId: string,
  member: string
): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name)
    VALUES (${groupId}, ${TENANT}, ${code}, ${code})
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
    VALUES (${TENANT}, 'user_group', ${groupId}, ${roleId},
            ${scopeId === TENANT ? "tenant" : "office"}, ${scopeId})
  `;
  await admin`
    INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
    VALUES (${TENANT}, ${groupId}, ${member})
  `;
}

/** Confines a person to `scopeId` with a scope assignment of their own. */
async function confine(
  userId: string,
  scopeId: string,
  options: GrantWindow & { roleId?: string; revoked?: boolean } = {}
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, role_id, scope_type, scope_id,
       effective_from, effective_to, granted_by_tenant_user_id, status,
       revoked_at, revoked_by_tenant_user_id, revoke_reason)
    VALUES (${TENANT}, ${userId}, ${options.roleId ?? null}, 'office', ${scopeId},
            ${options.from ?? new Date(Date.now() - 10 * DAY)},
            ${options.to ?? null}, ${OWNER},
            ${options.revoked ? "revoked" : "active"},
            ${options.revoked ? new Date() : null},
            ${options.revoked ? OWNER : null},
            ${options.revoked ? "ended" : null})
  `;
}

async function seedFixtures(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'bound-scope', 'Bound Scope', 'active')
  `;
  await seedUser(HOLDER, "holder");
  await seedUser(OWNER, "owner");
  await seedUser(TARGET, "target");
  await seedUser(GROUPED, "grouped");

  K = (await admin`
    SELECT id, module_key || '.' || activity_code || '.' || action AS key
    FROM awcms_permissions
    WHERE scope = 'tenant' AND module_key = 'blog_content'
    ORDER BY module_key, activity_code, action LIMIT 3
  `) as Array<{ id: string; key: string }>;
  expect(K).toHaveLength(3);

  const platform = (await admin`
    SELECT id FROM awcms_permissions WHERE scope = 'platform' LIMIT 1
  `) as { id: string }[];
  const excluded = (await admin`
    SELECT id FROM awcms_permissions
    WHERE module_key = 'hr_workforce'
      AND activity_code = 'geolocation_evidence' AND action = 'configure'
  `) as { id: string }[];

  const assigner = (await admin`
    SELECT id FROM awcms_permissions
    WHERE module_key = 'identity_access'
      AND activity_code = 'business_scope_assignments' AND action = 'create'
  `) as { id: string }[];

  expect(assigner).toHaveLength(1);
  expect(platform).toHaveLength(1);
  expect(excluded).toHaveLength(1);

  await seedRole(ROLE_HOLDER, "holder", [K[0]!.id, K[1]!.id]);
  await seedRole(ROLE_OWNER, "owner", [], true);
  await seedRole(ROLE_SMALL, "small", [K[0]!.id]);
  await seedRole(ROLE_BIG, "big", [K[0]!.id, K[1]!.id, K[2]!.id]);
  await seedRole(ROLE_EXTRA, "extra", [K[2]!.id]);
  await seedRole(ROLE_PLATFORM, "platformrole", [platform[0]!.id]);
  await seedRole(ROLE_EXCLUDED, "excluded", [excluded[0]!.id]);

  await seedRole(ROLE_ASSIGNER, "assigner", [assigner[0]!.id]);

  // Whoever reaches the service holds the create key; the route requires it.
  await seedGrant(HOLDER, ROLE_ASSIGNER, TENANT);
  await seedGrant(GROUPED, ROLE_ASSIGNER, TENANT);
  await seedGrant(HOLDER, ROLE_HOLDER, TENANT);
  await seedGrant(OWNER, ROLE_OWNER, TENANT);
  await seedGroupGrant(GROUP_BIG, "big-group", ROLE_BIG, TENANT, GROUPED);
}

type AssignOptions = {
  roleId?: string | null;
  target?: string;
  sodRules?: SoDRuleDescriptor[];
};

function assign(actor: string, scopeId: string, options: AssignOptions = {}) {
  const now = new Date();

  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    createBusinessScopeAssignment(
      tx,
      TENANT,
      actor,
      {
        tenantUserId: options.target ?? TARGET,
        roleId: options.roleId === undefined ? null : options.roleId,
        scopeType: "office",
        scopeId,
        effectiveFrom: now,
        effectiveTo: null,
        isTemporary: false,
        reason: null
      },
      { hierarchyPort, sodRules: options.sodRules ?? [] },
      now
    )
  );
}

/** `ok`, or the reason of the refusal. */
async function outcome(
  actor: string,
  scopeId: string,
  options: AssignOptions = {}
): Promise<string> {
  const result = await assign(actor, scopeId, options);

  return result.ok ? "ok" : result.reason;
}

type BoundAudit = {
  action: string;
  severity: string;
  actor: string;
  resource_type: string;
  resource_id: string;
  attributes: Record<string, unknown>;
};

async function boundAudits(): Promise<BoundAudit[]> {
  return (await getAdminSql()`
    SELECT action, severity, actor_tenant_user_id::text AS actor,
           resource_type, resource_id::text AS resource_id, attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${TENANT}
      AND action IN ('grant_bound_refused', 'grant_bound_would_refuse')
    ORDER BY created_at, attributes->>'rule'
  `) as BoundAudit[];
}

/** Every table a refused assignment could have touched, the audit trail apart. */
async function footprint(): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT count(*)::int FROM awcms_business_scope_assignments) AS assignments,
      (SELECT count(*)::int FROM awcms_business_scope_assignment_events) AS events,
      (SELECT count(*)::int FROM awcms_sod_conflict_evaluations) AS evaluations,
      (SELECT count(*)::int FROM awcms_access_policies) AS policies
  `) as unknown[];

  return JSON.stringify(rows[0]);
}

async function auditCount(): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = ${TENANT}
  `) as { n: number }[];

  return rows[0]!.n;
}

/** K1 and K3 together are a conflict anywhere in the tenant. */
const conflictRule = (): SoDRuleDescriptor => ({
  ruleKey: "blog_content.test_separation",
  ownerModuleKey: "blog_content",
  description: "Test rule.",
  conflictingPermissionKeys: [K[0]!.key, K[2]!.key],
  scopeApplicability: "global_within_tenant",
  severity: "high",
  exceptionPolicy: { allowed: false }
});

const suite = integrationEnabled ? describe : describe.skip;

suite("the bound on a business-scope assignment (Issue #2176)", () => {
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

  describe("the key rule", () => {
    test("a subset and an equal set of the tenant-wide holdings are assigned", async () => {
      expect(await outcome(HOLDER, A, { roleId: ROLE_SMALL })).toBe("ok");
      expect(await outcome(HOLDER, A, { roleId: ROLE_HOLDER })).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });

    test("one key over: refused, nothing written but the audit row, no key and no scope id in it", async () => {
      const before = await footprint();
      const audits = await auditCount();

      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
      expect(await footprint()).toBe(before);
      expect(await auditCount()).toBe(audits + 1);

      const rows = await boundAudits();

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "grant_bound_refused",
        severity: "warning",
        actor: HOLDER,
        resource_type: "tenant_user",
        resource_id: TARGET
      });
      expect(rows[0]!.attributes).toEqual({
        rule: "role_not_within_holdings",
        mode: "enforce",
        path: "assign_business_scope",
        roleIds: [ROLE_BIG],
        permissionIds: [],
        keysOverBound: 1,
        scopeType: "office"
      });
    });

    test("tenant-wide keys held through a group count", async () => {
      expect(await outcome(GROUPED, A, { roleId: ROLE_BIG })).toBe("ok");
    });

    test("a scoped grant at the assigned scope counts, directly and through a group", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, A);
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe("ok");

      await seedGroupGrant(GROUP_SCOPED, "scoped-group", ROLE_EXTRA, B, HOLDER);
      expect(await outcome(HOLDER, B, { roleId: ROLE_BIG })).toBe("ok");
    });

    test("a scoped grant at an ancestor counts", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, PARENT);
      expect(await outcome(HOLDER, A_CHILD, { roleId: ROLE_BIG })).toBe("ok");
    });

    test("a scoped grant at a descendant does not count", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, A_CHILD);
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
    });

    test("a scoped grant at a sibling does not count", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, B);
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
    });

    test("an expired, a future or a deleted-role scoped grant does not count", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, A, {
        to: new Date(Date.now() - DAY)
      });
      await seedGrant(HOLDER, ROLE_EXTRA, PARENT, {
        from: new Date(Date.now() + DAY)
      });
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );

      await seedGrant(HOLDER, ROLE_EXTRA, B);
      expect(await outcome(HOLDER, B, { roleId: ROLE_BIG })).toBe("ok");
      await getAdminSql()`
        UPDATE awcms_roles SET deleted_at = now() WHERE id = ${ROLE_EXTRA}
      `;
      expect(await outcome(HOLDER, B, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
    });

    test("the role on the granter's own scope assignment confers no key", async () => {
      await confine(HOLDER, A, { roleId: ROLE_EXTRA });
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
    });

    test("a scoped key does not widen a tenant-wide grant", async () => {
      await seedGrant(HOLDER, ROLE_EXTRA, A);
      await expect(
        withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          assignRole(tx, TENANT, HOLDER, TARGET, ROLE_BIG)
        )
      ).rejects.toThrow(RoleNotWithinHoldingsError);
    });

    test("the owner exception: an excluded key is assigned, a platform key outside the platform tenant is not", async () => {
      expect(await outcome(OWNER, A, { roleId: ROLE_EXCLUDED })).toBe("ok");
      expect(await outcome(HOLDER, A, { roleId: ROLE_EXCLUDED })).toBe(
        "role_not_within_holdings"
      );
      expect(await outcome(OWNER, A, { roleId: ROLE_PLATFORM })).toBe(
        "role_not_within_holdings"
      );
    });

    test("no role named: there is no key to compare", async () => {
      expect(await outcome(HOLDER, A, { roleId: null })).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });
  });

  describe("the scope rule", () => {
    test("a granter confined to A assigns A and what is under A", async () => {
      await confine(HOLDER, A);

      for (const scopeId of [
        A,
        A_CHILD,
        A.toUpperCase(),
        A.replaceAll("-", "")
      ]) {
        expect(await outcome(HOLDER, scopeId, { roleId: ROLE_SMALL })).toBe(
          "ok"
        );
        expect(await outcome(HOLDER, scopeId)).toBe("ok");
      }
      expect(await boundAudits()).toEqual([]);
    });

    test("a sibling and the parent are refused, with and without a role, and only the audit row is written", async () => {
      await confine(HOLDER, A);

      const before = await footprint();
      let audits = await auditCount();

      for (const scopeId of [B, PARENT]) {
        for (const roleId of [ROLE_SMALL, null]) {
          expect(await outcome(HOLDER, scopeId, { roleId })).toBe(
            "scope_not_within_holdings"
          );
          audits += 1;
          expect(await auditCount()).toBe(audits);
        }
      }

      expect(await footprint()).toBe(before);

      const rows = await boundAudits();

      expect(rows).toHaveLength(4);
      expect(rows[0]).toMatchObject({
        action: "grant_bound_refused",
        severity: "warning",
        actor: HOLDER,
        resource_type: "tenant_user",
        resource_id: TARGET
      });
      expect(rows[0]!.attributes).toEqual({
        rule: "scope_not_within_holdings",
        mode: "enforce",
        path: "assign_business_scope",
        scopeType: "office"
      });
    });

    test("an unconfined granter and an owner are free", async () => {
      expect(await outcome(HOLDER, B)).toBe("ok");

      await confine(OWNER, A);
      expect(await outcome(OWNER, B)).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });

    test("a granter whose create key is not tenant-wide is confined, and a scoped grant is not a held scope", async () => {
      await seedUser(SCOPED, "scoped");
      await seedGrant(SCOPED, ROLE_ASSIGNER, A);

      for (const scopeId of [A, B]) {
        expect(await outcome(SCOPED, scopeId)).toBe(
          "scope_not_within_holdings"
        );
      }

      // An assignment of their own is.
      await confine(SCOPED, A);
      expect(await outcome(SCOPED, A)).toBe("ok");
      expect(await outcome(SCOPED, B)).toBe("scope_not_within_holdings");
      expect(await boundAudits()).toHaveLength(3);

      process.env[MODE] = "report";
      expect(await outcome(SCOPED, B)).toBe("ok");
      expect(await boundAudits()).toHaveLength(4);

      process.env[MODE] = "off";
      expect(await outcome(SCOPED, B)).toBe("ok");
      expect(await boundAudits()).toHaveLength(4);
    });

    test("a confinement that has not started confines and holds nothing", async () => {
      await confine(HOLDER, A, { from: new Date(Date.now() + DAY) });
      expect(await outcome(HOLDER, A)).toBe("scope_not_within_holdings");
    });

    test("an ended or revoked confinement no longer confines", async () => {
      await confine(HOLDER, A, { to: new Date(Date.now() - DAY) });
      await confine(HOLDER, A_CHILD, { revoked: true });
      expect(await outcome(HOLDER, B)).toBe("ok");
    });

    test("an ended assignment is not a scope the granter holds", async () => {
      await confine(HOLDER, A);
      await confine(HOLDER, B, { to: new Date(Date.now() - DAY) });
      expect(await outcome(HOLDER, B)).toBe("scope_not_within_holdings");
    });

    test("a revoked assignment, or one another person holds, is not a scope the granter holds", async () => {
      await confine(HOLDER, A);
      await confine(HOLDER, B, { revoked: true });
      await confine(OWNER, B);
      expect(await outcome(HOLDER, B)).toBe("scope_not_within_holdings");
    });

    test("a scoped role grant does not make a scope one the granter may give away", async () => {
      // A scope assignment covers every action at its scope; a scoped grant only
      // the actions of its role. So the second does not justify giving the first.
      await confine(HOLDER, A);
      await seedGrant(HOLDER, ROLE_HOLDER, B);
      expect(await outcome(HOLDER, B)).toBe("scope_not_within_holdings");
    });

    test("a granter with more than 200 scopes can still give away each of them", async () => {
      await getAdminSql()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
           granted_by_tenant_user_id, status)
        SELECT ${TENANT}, ${HOLDER}, 'office',
               ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
               now() - interval '1 day', ${OWNER}, 'active'
        FROM generate_series(1, 205) AS n
      `;
      await confine(HOLDER, A);
      expect(await outcome(HOLDER, A)).toBe("ok");
    });
  });

  describe("the switch", () => {
    const cases: Array<[string, string, () => AssignOptions, string]> = [
      ["within both bounds", A, () => ({ roleId: ROLE_SMALL }), "ok"],
      ["over the key bound", A, () => ({ roleId: ROLE_BIG }), "ok"],
      ["over the scope bound", B, () => ({ roleId: null }), "ok"],
      ["over both", B, () => ({ roleId: ROLE_BIG }), "ok"],
      [
        "over the key bound with a segregation-of-duties conflict",
        A,
        () => ({ roleId: ROLE_BIG, sodRules: [conflictRule()] }),
        "sod_conflict"
      ]
    ];

    for (const [name, scopeId, options, expected] of cases) {
      test(`off and report give the same result: ${name}`, async () => {
        await confine(HOLDER, A);
        // The conflicting half, so the last case has something to conflict with.
        await seedGrant(TARGET, ROLE_EXTRA, TENANT);

        const seen: string[] = [];

        for (const mode of ["off", "report", undefined]) {
          if (mode === undefined) delete process.env[MODE];
          else process.env[MODE] = mode;

          const before = JSON.parse(await footprint());
          const result = await assign(HOLDER, scopeId, options());
          const after = JSON.parse(await footprint());

          expect(result.ok ? "ok" : result.reason).toBe(expected);
          seen.push(
            JSON.stringify({
              outcome: result.ok
                ? {
                    tenantUserId: result.assignment.tenantUserId,
                    roleId: result.assignment.roleId,
                    scopeId: result.assignment.scopeId,
                    status: result.assignment.status,
                    grantedBy: result.assignment.grantedByTenantUserId
                  }
                : result,
              written: Object.keys(after).map((k) => after[k] - before[k])
            })
          );
        }

        expect(new Set(seen).size).toBe(1);
      });
    }

    test("off writes no audit row of either rule", async () => {
      process.env[MODE] = "off";
      await confine(HOLDER, A);
      expect(await outcome(HOLDER, B, { roleId: ROLE_BIG })).toBe("ok");
      expect(await boundAudits()).toEqual([]);
    });

    test("report accepts and writes one row per broken rule", async () => {
      process.env[MODE] = "report";
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe("ok");

      const first = await boundAudits();

      expect(first).toHaveLength(1);
      expect(first[0]!.action).toBe("grant_bound_would_refuse");
      expect(first[0]!.attributes).toMatchObject({
        rule: "role_not_within_holdings",
        mode: "report",
        path: "assign_business_scope",
        keysOverBound: 1
      });

      await confine(HOLDER, A);
      expect(await outcome(HOLDER, B, { roleId: ROLE_BIG })).toBe("ok");
      expect(
        (await boundAudits()).slice(1).map((row) => row.attributes.rule)
      ).toEqual(["role_not_within_holdings", "scope_not_within_holdings"]);
    });

    test("an unknown value fails closed for both rules", async () => {
      process.env[MODE] = "enforced";
      expect(await outcome(HOLDER, A, { roleId: ROLE_BIG })).toBe(
        "role_not_within_holdings"
      );
      await confine(HOLDER, A);
      expect(await outcome(HOLDER, B)).toBe("scope_not_within_holdings");
    });
  });

  describe("the checks around it keep their place", () => {
    test("both rules run before the segregation-of-duties evaluation, which writes rows", async () => {
      await seedGrant(TARGET, ROLE_EXTRA, TENANT);

      const before = await footprint();

      expect(
        await outcome(HOLDER, A, {
          roleId: ROLE_BIG,
          sodRules: [conflictRule()]
        })
      ).toBe("role_not_within_holdings");

      await confine(HOLDER, A);
      const confined = await footprint();

      expect(
        await outcome(HOLDER, B, {
          roleId: ROLE_SMALL,
          sodRules: [conflictRule()]
        })
      ).toBe("scope_not_within_holdings");
      expect(JSON.parse(confined).evaluations).toBe(0);
      expect(JSON.parse(before).evaluations).toBe(0);
      expect(await footprint()).toBe(confined);

      // Within both bounds the conflict is still found, and still recorded.
      expect(
        await outcome(HOLDER, A, {
          roleId: ROLE_SMALL,
          sodRules: [conflictRule()]
        })
      ).toBe("sod_conflict");
      expect(JSON.parse(await footprint()).evaluations).toBe(1);
    });

    test("ids are compared in normalized form in the segregation-of-duties evaluation too", async () => {
      const sameScope: SoDRuleDescriptor = {
        ...conflictRule(),
        scopeApplicability: "same_scope_only"
      };

      await confine(TARGET, A, { roleId: ROLE_EXTRA });

      for (const scopeId of [A, A.toUpperCase(), A.replaceAll("-", "")]) {
        expect(
          await outcome(HOLDER, scopeId, {
            roleId: ROLE_SMALL,
            sodRules: [sameScope]
          })
        ).toBe("sod_conflict");
      }
      expect(
        await outcome(HOLDER, B, { roleId: ROLE_SMALL, sodRules: [sameScope] })
      ).toBe("ok");
    });

    test("self-grant, unknown person, unknown role and unresolved scope answer first and are not audited as a bound", async () => {
      await confine(HOLDER, A);
      expect(
        await outcome(HOLDER, B, { roleId: ROLE_BIG, target: HOLDER })
      ).toBe("self_grant_denied");
      expect(
        await outcome(HOLDER, B, { roleId: ROLE_BIG, target: id(99) })
      ).toBe("tenant_user_not_found");
      expect(await outcome(HOLDER, B, { roleId: id(98) })).toBe(
        "role_not_found"
      );
      expect(await outcome(HOLDER, id(97), { roleId: ROLE_BIG })).toBe(
        "scope_unresolved"
      );
      expect(await boundAudits()).toEqual([]);
    });
  });
});
