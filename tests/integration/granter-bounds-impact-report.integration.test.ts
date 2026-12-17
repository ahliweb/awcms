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

async function seedDelegated(creator: string, roleId: string): Promise<string> {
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
       purpose, access_code_hash, created_at, expires_at)
    VALUES (${TENANT}, ${PARTNER}, ${roleId}, ${creator}, 'incident 4711',
            ${`code-${roleId}-${creator}`}, now() - interval '1 hour',
            now() + interval '7 days')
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

function report(tenantId: string) {
  return withTenantOrThrow(
    getRuntimeSql(),
    tenantId,
    (tx) =>
      buildGranterBoundsImpactReport(tx, tenantId, new Date(), 30, "report"),
    { workClass: "maintenance" }
  );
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

  test("an invitation within the creator's holdings, an owner's, and a dead one are not flagged", async () => {
    await seedInvitation(HOLDER, ROLE_SMALL, "within@example.test");
    await seedInvitation(OWNER, ROLE_BIG, "owner@example.test");
    await seedInvitation(HOLDER, ROLE_BIG, "expired@example.test", {
      expired: true
    });
    await seedInvitation(HOLDER, ROLE_BIG, "revoked@example.test", {
      status: "revoked"
    });

    const result = await report(TENANT);

    expect(result.pendingInvitations.pending).toBe(2);
    expect(result.pendingInvitations.overBound).toBe(0);
    expect(result.verdict.ready).toBe(true);
  });

  test("a clean tenant is ready, and another tenant's rows never leak in", async () => {
    await seedAudit("grant_bound_would_refuse", HOLDER, "assign_role", 1);
    await seedInvitation(HOLDER, ROLE_BIG, "over@example.test");

    const result = await report(CLEAN);

    expect(result.recent.wouldRefuseAttempts).toBe(0);
    expect(result.pendingInvitations.pending).toBe(0);
    expect(result.unredeemedDelegatedGrants.pending).toBe(0);
    expect(result.verdict).toEqual({ ready: true, reasons: [] });
    expect(formatReport(result).join("\n")).toContain("safe to switch");
  });
});
