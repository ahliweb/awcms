/**
 * `GET /api/v1/users` over HTTP (Issue #1727): the two things only a real
 * handler can show.
 *
 *  - VALIDATION COMES AFTER THE DECISION. A caller who may not read users gets
 *    403 for a malformed cursor, an over-long `q`, a bad status/sort/limit —
 *    never a 400 that would describe the endpoint's query shape.
 *  - THE NAME BRANCH OF `q` NEEDS `profile_identity.profile_management.read`
 *    on top of `identity_access.access_control.read` ("Read roles,
 *    permissions, and decision logs" does not entitle anyone to people's
 *    names). Without it only the exact-identifier match applies.
 *
 * WORLD 2 (harness.ts): the handlers use `getDatabaseClient()`, so the fixtures
 * are seeded into that same database.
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
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { GET as listUsersRoute } from "../../src/pages/api/v1/users/index";

const TENANT = "f1727a00-0000-4000-8000-000000000001";
const NONE_TOKEN = generateSessionToken();
const READ_ONLY_TOKEN = generateSessionToken();
const FULL_TOKEN = generateSessionToken();

let handlerReady = false;

async function seedUser(name: string, email: string): Promise<string> {
  const admin = getHandlerAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${name}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${email}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    SELECT ${TENANT}, ${identity[0]!.id}, ${hashSessionToken(`${email}`)}, now() + interval '8 hours'
  `;
  return user[0]!.id;
}

async function caller(
  label: string,
  token: string,
  permissions: [string, string, string][]
): Promise<void> {
  const admin = getHandlerAdminSql();
  const userId = await seedUser(`Caller ${label}`, `${label}@caller.example`);
  await admin`
    UPDATE awcms_sessions SET token_hash = ${hashSessionToken(token)}
    WHERE token_hash = ${hashSessionToken(`${label}@caller.example`)}
  `;
  if (permissions.length === 0) return;

  const role = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, ${`caller-${label}`}, ${`caller-${label}`}) RETURNING id
  `) as { id: string }[];
  for (const [module, activity, action] of permissions) {
    await admin`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${TENANT}, ${role[0]!.id}, id FROM awcms_permissions
      WHERE module_key = ${module} AND activity_code = ${activity} AND action = ${action}
    `;
  }
  await withTenantOrThrow(getHandlerDatabaseClient(), TENANT, (tx) =>
    grantRolePolicy(tx, TENANT, {
      tenantUserId: userId,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "users http fixture"
    })
  );
}

async function get(token: string, query: string) {
  const result = await invoke<{ data: { items: { id: string }[] } }>(
    listUsersRoute,
    {
      path: `/api/v1/users${query}`,
      headers: {
        authorization: `Bearer ${token}`,
        "x-awcms-tenant-id": TENANT
      }
    }
  );
  return { status: result.status, body: result.body };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("GET /api/v1/users over HTTP (Issue #1727)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    await getHandlerAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'users-http', 'users-http')
    `;
    await caller("none", NONE_TOKEN, []);
    await caller("ro", READ_ONLY_TOKEN, [
      ["identity_access", "access_control", "read"]
    ]);
    await caller("full", FULL_TOKEN, [
      ["identity_access", "access_control", "read"],
      ["profile_identity", "profile_management", "read"]
    ]);
    await seedUser("Zed Zebra", "zz@x.example");
  });

  test("a caller without the permission gets 403 for malformed input, never 400", async () => {
    if (!handlerReady) return;
    for (const query of [
      "?cursor=garbage",
      `?q=${"x".repeat(101)}`,
      "?status=bogus",
      "?sort=bogus",
      "?dir=sideways",
      "?limit=0"
    ]) {
      expect({ query, status: (await get(NONE_TOKEN, query)).status }).toEqual({
        query,
        status: 403
      });
    }
    // The same input from an entitled caller IS a 400.
    expect((await get(READ_ONLY_TOKEN, "?cursor=garbage")).status).toBe(400);
  });

  test("the name branch of q needs profile read; the exact identifier does not", async () => {
    if (!handlerReady) return;
    const count = async (token: string, q: string) => {
      const response = await get(token, `?q=${encodeURIComponent(q)}`);
      expect(response.status).toBe(200);
      return response.body.data.items.length;
    };

    expect(await count(READ_ONLY_TOKEN, "Zebra")).toBe(0);
    expect(await count(FULL_TOKEN, "Zebra")).toBe(1);
    expect(await count(READ_ONLY_TOKEN, "zz@x.example")).toBe(1);
  });
});
