/**
 * `POST /api/v1/identity/business-scope/assignments` under the granter bound
 * (ADR-0191 amendment 4, Issue #2176), through the REAL route handler against a
 * real PostgreSQL (WORLD-2 of the harness).
 *
 * What only the route can prove: the two 409 codes, that a refusal COMMITS its
 * audit row (the route answers from inside the transaction), that it saves no
 * idempotency record, and that a replay in `report` mode is unchanged.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as createAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as revokeAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/[id]/revoke";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const MODE = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";
const PATH = "/api/v1/identity/business-scope/assignments";

let tenantId = "";
let ownerUserId = "";
let granterId = "";
let granterToken = "";
let revokerToken = "";
let targetId = "";
let smallRole = "";
let bigRole = "";
let officeA = "";
let officeB = "";
let ready = false;

const admin = () => getHandlerAdminSql();
const suite = integrationEnabled ? describe : describe.skip;

type Answer = {
  error?: { code: string; message?: string };
  data?: { assignment: { id: string; scopeId: string } };
};

function post(body: Record<string, unknown>, key: string) {
  return invoke<Answer>(createAssignment, {
    method: "POST",
    path: PATH,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${granterToken}`,
      "idempotency-key": key
    },
    body,
    routePattern: PATH,
    locals: { correlationId: crypto.randomUUID() }
  });
}

function postRevoke(id: string, key: string, token = revokerToken) {
  return invoke<Answer>(revokeAssignment, {
    method: "POST",
    path: `${PATH}/${id}/revoke`,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": key
    },
    body: { revokeReason: "no longer needed" },
    params: { id },
    routePattern: `${PATH}/[id]/revoke`,
    locals: { correlationId: crypto.randomUUID() }
  });
}

/** Confines a person to `officeId`; returns the assignment id. */
async function confine(userId: string, officeId: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
       granted_by_tenant_user_id, status)
    VALUES (${tenantId}, ${userId}, 'office', ${officeId},
            now() - interval '1 day', ${ownerUserId}, 'active')
    RETURNING id::text AS id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function openSession(identityId: string): Promise<string> {
  const token = generateSessionToken();

  await admin()`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours')
  `;

  return token;
}

async function seedPerson(label: string): Promise<[string, string]> {
  const sql = admin();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${label}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${label}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return [user[0]!.id, identity[0]!.id];
}

async function seedRole(code: string, keys: string[]): Promise<string> {
  const sql = admin();
  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${code}, ${code}) RETURNING id
  `) as { id: string }[];

  for (const key of keys) {
    const inserted = (await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${tenantId}, ${role[0]!.id}, id FROM awcms_permissions
      WHERE module_key || '.' || activity_code || '.' || action = ${key}
      RETURNING role_id
    `) as unknown[];

    expect(inserted).toHaveLength(1);
  }

  return role[0]!.id;
}

async function seedOffice(code: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name, office_type)
    VALUES (${tenantId}, ${code}, ${code}, 'branch') RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function counts() {
  const rows = (await admin()`
    SELECT
      (SELECT count(*)::int FROM awcms_business_scope_assignments
        WHERE tenant_id = ${tenantId}) AS assignments,
      (SELECT count(*)::int FROM awcms_business_scope_assignment_events
        WHERE tenant_id = ${tenantId}) AS events,
      (SELECT count(*)::int FROM awcms_idempotency_keys
        WHERE tenant_id = ${tenantId}) AS idempotency,
      (SELECT count(*)::int FROM awcms_audit_events
        WHERE tenant_id = ${tenantId}
          AND action = 'grant_bound_refused') AS refused,
      (SELECT count(*)::int FROM awcms_audit_events
        WHERE tenant_id = ${tenantId}
          AND action = 'grant_bound_would_refuse') AS would_refuse
  `) as Array<Record<string, number>>;

  return rows[0]!;
}

suite("the assignment route under the granter bound (Issue #2176)", () => {
  const previous = process.env[MODE];

  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
    if (!ready) return;

    await resetHandlerDatabase();

    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Scope Bound Co",
          tenantCode: "scope-bound-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: "scope-bound-owner@example.com",
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        },
        cookies: createCookieJar()
      }
    );

    tenantId = setup.body.data.tenantId;

    const sql = admin();
    const owner = (await sql`
      SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId}
    `) as { id: string }[];

    ownerUserId = owner[0]!.id;

    const [granter, granterIdentity] = await seedPerson("scope-granter");

    granterId = granter;
    [targetId] = await seedPerson("scope-target");
    granterToken = await openSession(granterIdentity);

    smallRole = await seedRole("scope-small", [
      "identity_access.business_scope_assignments.create"
    ]);
    bigRole = await seedRole("scope-big", [
      "identity_access.business_scope_assignments.create",
      "identity_access.business_scope_assignments.revoke"
    ]);
    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, 'tenant_user', ${granterId}, ${smallRole}, 'tenant', ${tenantId})
    `;
    officeA = await seedOffice("branch-a");
    officeB = await seedOffice("branch-b");
    // The granter is confined to branch A.
    await confine(granterId, officeA);

    // So is the revoker, who holds the revoke key and nothing else.
    const [revokerId, revokerIdentity] = await seedPerson("scope-revoker");
    const revokeRole = await seedRole("scope-revoke", [
      "identity_access.business_scope_assignments.revoke"
    ]);

    revokerToken = await openSession(revokerIdentity);
    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, 'tenant_user', ${revokerId}, ${revokeRole}, 'tenant', ${tenantId})
    `;
    await confine(revokerId, officeA);
  });

  afterAll(async () => {
    if (ready) await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[MODE];
    else process.env[MODE] = previous;
  });

  test("enforce: 409 for the role and for the scope; the audit row is kept, nothing else is", async () => {
    if (!ready) return;
    process.env[MODE] = "enforce";

    const before = await counts();
    const role = await post(
      {
        tenantUserId: targetId,
        roleId: bigRole,
        scopeType: "office",
        scopeId: officeA
      },
      "bound-role"
    );

    expect(role.status).toBe(409);
    expect(role.body.error?.code).toBe("ROLE_NOT_WITHIN_HOLDINGS");
    expect(JSON.stringify(role.body)).not.toContain("revoke");

    const scope = await post(
      { tenantUserId: targetId, scopeType: "office", scopeId: officeB },
      "bound-scope"
    );

    expect(scope.status).toBe(409);
    expect(scope.body.error?.code).toBe("SCOPE_NOT_WITHIN_HOLDINGS");
    expect(JSON.stringify(scope.body)).not.toContain(officeB);
    expect(await counts()).toEqual({
      ...before,
      refused: before.refused! + 2
    });
  });

  test("a refused key is not spent: the same request passes once the switch is back in report, and then replays", async () => {
    if (!ready) return;

    const body = {
      tenantUserId: targetId,
      roleId: bigRole,
      scopeType: "office",
      scopeId: officeB
    };

    process.env[MODE] = "enforce";
    expect((await post(body, "bound-retry")).status).toBe(409);

    process.env[MODE] = "report";

    const before = await counts();
    const first = await post(body, "bound-retry");

    expect(first.status).toBe(200);
    expect(first.body.data?.assignment.scopeId).toBe(officeB);

    const written = await counts();

    // Both rules are broken, so report mode records both.
    expect(written).toEqual({
      ...before,
      assignments: before.assignments! + 1,
      events: before.events! + 1,
      idempotency: before.idempotency! + 1,
      would_refuse: before.would_refuse! + 2
    });

    const replay = await post(body, "bound-retry");

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);

    // A stored answer stays the answer under enforce as well.
    process.env[MODE] = "enforce";
    expect((await post(body, "bound-retry")).body).toEqual(first.body);
    expect(await counts()).toEqual(written);
  });

  test("ids are compared in normalized form, in every mode", async () => {
    if (!ready) return;

    for (const mode of ["off", "report", "enforce"]) {
      process.env[MODE] = mode;

      const before = await counts();
      const spellings = [
        granterId,
        granterId.toUpperCase(),
        granterId.replaceAll("-", ""),
        `{${granterId}}`
      ];

      for (const [index, tenantUserId] of spellings.entries()) {
        const answer = await post(
          { tenantUserId, scopeType: "office", scopeId: officeA },
          `bound-self-${mode}-${index}`
        );

        expect(answer.status).toBe(403);
        expect(answer.body.error?.code).toBe("SELF_GRANT_DENIED");
      }

      expect(await counts()).toEqual(before);
    }
  });

  test("the default is report: nobody is refused", async () => {
    if (!ready) return;
    delete process.env[MODE];

    const answer = await post(
      { tenantUserId: targetId, scopeType: "office", scopeId: officeB },
      "bound-default"
    );

    expect(answer.status).toBe(200);
  });

  test("revoke, enforce: 409 for the last confinement; the key is not spent, and passes in report", async () => {
    if (!ready) return;

    const [person] = await seedPerson("scope-single");
    const last = await confine(person, officeB);

    process.env[MODE] = "enforce";

    const before = await counts();
    const refused = await postRevoke(last, "bound-revoke");

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("LAST_SCOPE_ASSIGNMENT");
    expect(JSON.stringify(refused.body)).not.toContain(officeB);
    expect(await counts()).toEqual({
      ...before,
      refused: before.refused! + 1
    });

    expect(refused.body.error?.message).toBe(
      "Ending this scope assignment would leave the person without a scope limit, now or later. Only an owner, or someone who is not confined to a scope, can revoke it."
    );

    // Another confinement stays that ends no earlier, so this one may go.
    const second = await confine(person, officeA);

    expect((await postRevoke(second, "bound-revoke-second")).status).toBe(200);

    process.env[MODE] = "report";

    const open = await counts();
    const first = await postRevoke(last, "bound-revoke");
    const written = await counts();

    expect(first.status).toBe(200);
    expect(written).toEqual({
      ...open,
      events: open.events! + 1,
      idempotency: open.idempotency! + 1,
      would_refuse: open.would_refuse! + 1
    });

    process.env[MODE] = "enforce";

    const replay = await postRevoke(last, "bound-revoke");

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await counts()).toEqual(written);
  });

  test("revoke, enforce: the permission is asked before the rule, and the id is compared in normalized form", async () => {
    if (!ready) return;
    process.env[MODE] = "enforce";

    const [person] = await seedPerson("scope-order");
    const last = await confine(person, officeB);
    const before = await counts();

    // The granter is confined as well, and does not hold the revoke key.
    const denied = await postRevoke(last, "bound-order", granterToken);

    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe("ACCESS_DENIED");
    expect(await counts()).toEqual(before);

    const refused = await postRevoke(last.toUpperCase(), "bound-order-upper");

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("LAST_SCOPE_ASSIGNMENT");
    expect(await counts()).toEqual({ ...before, refused: before.refused! + 1 });
  });

  test("revoke, default: nobody is refused", async () => {
    if (!ready) return;
    delete process.env[MODE];

    const [person] = await seedPerson("scope-default");

    expect(
      (await postRevoke(await confine(person, officeB), "bound-revoke-default"))
        .status
    ).toBe(200);
  });
});
