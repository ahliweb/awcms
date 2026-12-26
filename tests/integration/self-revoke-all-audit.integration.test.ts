/**
 * #1643 (S5 of #1531) — the self-service "sign me out everywhere else" leaves
 * an audit entry, against a real PostgreSQL and as the runtime role.
 *
 * The unit suite (`tests/session-directory.test.ts`) pins the statement shape
 * against a recording fake. This file pins what the fake cannot: that the
 * INSERT is accepted by FORCE RLS on `awcms_audit_events` under the tenant
 * context the route opens, that it commits with the revocation, and that the
 * stored row carries ids and a count only.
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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import {
  revokeOtherOwnSessions,
  SELF_REVOKED_ALL_AUDIT_ACTION
} from "../../src/modules/identity-access/application/session-directory";

const TENANT = "c4444444-4444-4444-8444-444444444444";
const USER = "c4000000-0000-4000-8000-000000000001";

const CURRENT = generateSessionToken();
const OTHERS = ["self-revoke-other-1", "self-revoke-other-2"];

let identityId = "";

async function seedFixtures(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'self-revoke', 'Self Revoke Tenant')
  `;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Self Revoker')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'self-revoker@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  identityId = identity[0]!.id;

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${USER}, ${TENANT}, ${identityId})
  `;

  for (const token of [CURRENT, ...OTHERS]) {
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identityId}, ${hashSessionToken(token)}, now() + interval '8 hours')
    `;
  }
}

async function revokeOthers() {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    revokeOtherOwnSessions(tx, TENANT, hashSessionToken(CURRENT), new Date())
  );
}

type AuditRow = {
  actor_tenant_user_id: string | null;
  module_key: string;
  resource_type: string;
  resource_id: string | null;
  severity: string;
  attributes: Record<string, unknown> | null;
};

async function auditRows(): Promise<AuditRow[]> {
  return (await getAdminSql()`
    SELECT actor_tenant_user_id, module_key, resource_type, resource_id,
           severity, attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${TENANT} AND action = ${SELF_REVOKED_ALL_AUDIT_ACTION}
    ORDER BY created_at
  `) as AuditRow[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("self-service revoke-all is audited", () => {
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

  test("the revocation and its audit entry commit together, as the runtime role", async () => {
    expect(await revokeOthers()).toEqual({
      outcome: "revoked",
      revokedCount: 2
    });

    const revokedIds = (
      (await getAdminSql()`
        SELECT id FROM awcms_sessions
        WHERE tenant_id = ${TENANT} AND revoked_at IS NOT NULL
        ORDER BY id
      `) as { id: string }[]
    ).map((row) => row.id);

    expect(revokedIds).toHaveLength(2);

    const rows = await auditRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_tenant_user_id: USER,
      module_key: "identity_access",
      resource_type: "identity",
      resource_id: identityId,
      severity: "info"
    });
    expect(rows[0]!.attributes!.revokedCount).toBe(2);
    expect(
      [...(rows[0]!.attributes!.revokedSessionIds as string[])].sort()
    ).toEqual(revokedIds);
  });

  test("a second call revokes nothing and is still recorded", async () => {
    await revokeOthers();
    expect(await revokeOthers()).toEqual({
      outcome: "revoked",
      revokedCount: 0
    });

    const rows = await auditRows();

    expect(rows).toHaveLength(2);
    expect(rows[1]!.attributes!.revokedCount).toBe(0);
  });

  test("the stored row holds no token or token hash", async () => {
    await revokeOthers();

    const serialized = JSON.stringify(await auditRows());

    for (const token of [CURRENT, ...OTHERS]) {
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(hashSessionToken(token));
    }
  });
});
