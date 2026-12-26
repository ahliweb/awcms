/**
 * #1644 — the route `POST /api/v1/auth/sessions/end-everywhere` end to end:
 * Idempotency-Key required and replayed, one uniform 401, and the step-up gate
 * for a person who has a second factor (ADR-0058).
 *
 * WORLD 2 (harness.ts): real route handlers reach for `getDatabaseClient()`,
 * so this runs against the migrated `DATABASE_URL` database.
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
import { hashPassword } from "../../src/lib/auth/password";
import { POST as endEverywherePOST } from "../../src/pages/api/v1/auth/sessions/end-everywhere";

const TENANT_A = "c8888888-8888-4888-8888-888888888888";
const TENANT_B = "c9999999-9999-4999-8999-999999999999";
const CURRENT = generateSessionToken();
const OTHER_B = generateSessionToken();
const STRANGER_B = generateSessionToken();
const PASSWORD = "synthetic-correct-password";

let handlerReady = false;
let personPrincipal = "";

async function member(
  tenantId: string,
  principalId: string,
  email: string
): Promise<string> {
  const admin = getHandlerAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Member') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, principal_id)
    VALUES (${tenantId}, ${profile[0]!.id}, ${email}, 'x', ${principalId})
    RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
  `;
  return identity[0]!.id;
}

async function mint(tenantId: string, identityId: string, token: string) {
  await getHandlerAdminSql()`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at, credential_epoch)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)}, now() + interval '8 hours', 0)
  `;
}

async function seed(): Promise<void> {
  const admin = getHandlerAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT_A}, 'route-everywhere-a', 'A'),
           (${TENANT_B}, 'route-everywhere-b', 'B')
  `;

  personPrincipal = crypto.randomUUID();
  const stranger = crypto.randomUUID();

  await admin`
    INSERT INTO awcms_principals (id, email_normalized, password_hash)
    VALUES (${personPrincipal}, 'route-person@example.test', ${await hashPassword(PASSWORD)}),
           (${stranger}, 'route-stranger@example.test', ${await hashPassword(PASSWORD)})
  `;

  const a = await member(
    TENANT_A,
    personPrincipal,
    "route-person@example.test"
  );
  const b = await member(
    TENANT_B,
    personPrincipal,
    "route-person@example.test"
  );
  const s = await member(TENANT_B, stranger, "route-stranger@example.test");

  await mint(TENANT_A, a, CURRENT);
  await mint(TENANT_B, b, OTHER_B);
  await mint(TENANT_B, s, STRANGER_B);
}

function call(
  key: string | null,
  token = CURRENT,
  currentPassword: string | null = PASSWORD
) {
  return invoke<{ data?: { revokedCount: number }; error?: { code: string } }>(
    endEverywherePOST,
    {
      method: "POST",
      path: "/api/v1/auth/sessions/end-everywhere",
      headers: {
        authorization: `Bearer ${token}`,
        "x-awcms-tenant-id": TENANT_A,
        "content-type": "application/json",
        ...(key === null ? {} : { "idempotency-key": key })
      },
      body: currentPassword === null ? {} : { currentPassword }
    }
  );
}

async function revokedAt(token: string): Promise<Date | null> {
  const rows = (await getHandlerAdminSql()`
    SELECT revoked_at FROM awcms_sessions WHERE token_hash = ${hashSessionToken(token)}
  `) as { revoked_at: Date | null }[];
  return rows[0]!.revoked_at;
}

async function auditCount(): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_audit_events
    WHERE action = 'own_sessions.ended_everywhere'
  `) as { n: number }[];
  return rows[0]!.n;
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip("POST /api/v1/auth/sessions/end-everywhere", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (handlerReady) await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    await seed();
  });

  afterEach(async () => {
    if (handlerReady) await resetHandlerDatabase();
  });

  test("ends the other tenant's session, answers one count", async () => {
    if (!handlerReady) return;

    const res = await call("key-1");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ revokedCount: 1 });
    expect(JSON.stringify(res.body)).not.toContain(TENANT_B);
    expect(await revokedAt(OTHER_B)).not.toBeNull();
    expect(await revokedAt(CURRENT)).toBeNull();
    expect(await revokedAt(STRANGER_B)).toBeNull();
    expect(await auditCount()).toBe(2);
  });

  test("the same Idempotency-Key replays the first answer and writes nothing more", async () => {
    if (!handlerReady) return;

    const first = await call("key-1");
    const second = await call("key-1");

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await auditCount()).toBe(2);
  });

  test("no Idempotency-Key: 400 and nothing ends", async () => {
    if (!handlerReady) return;

    const res = await call(null);

    expect(res.status).toBe(400);
    expect(await revokedAt(OTHER_B)).toBeNull();
  });

  test("an unknown token and another tenant's token get the same 401", async () => {
    if (!handlerReady) return;

    const unknown = await call("key-x", generateSessionToken());
    const foreign = await call("key-y", STRANGER_B);

    expect(unknown.status).toBe(401);
    expect(foreign.status).toBe(401);
    expect(foreign.body).toEqual(unknown.body);
    expect(await revokedAt(STRANGER_B)).toBeNull();
  });

  test("without a second factor, no current password: 400 and nothing ends", async () => {
    if (!handlerReady) return;

    const res = await call("key-1", CURRENT, null);

    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe("PASSWORD_REQUIRED");
    expect(await revokedAt(OTHER_B)).toBeNull();
    expect(await auditCount()).toBe(0);
  });

  test("without a second factor, a wrong current password: refused and nothing ends", async () => {
    if (!handlerReady) return;

    const res = await call("key-1", CURRENT, "not-the-password");

    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe("INVALID_CREDENTIALS");
    expect(await revokedAt(OTHER_B)).toBeNull();
    expect(await auditCount()).toBe(0);
  });

  test("wrong current passwords spend the session's re-authentication budget: the session ends and the caller gets 401 (#1641)", async () => {
    if (!handlerReady) return;

    // DEFAULT_REAUTH_FAILURE_BUDGET is 3: the first two are refused as a bad
    // password, the third spends the budget and revokes THIS session.
    for (const key of ["key-b1", "key-b2"]) {
      const refused = await call(key, CURRENT, "not-the-password");
      expect(refused.status).toBe(400);
      expect(refused.body.error?.code).toBe("INVALID_CREDENTIALS");
    }

    const ended = await call("key-b3", CURRENT, "not-the-password");

    expect(ended.status).toBe(401);
    expect(ended.body.error?.code).toBe("AUTH_REQUIRED");
    expect(await revokedAt(CURRENT)).not.toBeNull();
    // Only the caller's own session ends; nothing "everywhere" happened.
    expect(await revokedAt(OTHER_B)).toBeNull();
    expect(await auditCount()).toBe(0);
  });

  test("with a second factor, an aal1 session is refused a step-up first", async () => {
    if (!handlerReady) return;

    await getHandlerAdminSql()`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, secret_ciphertext, status, activated_at)
      VALUES (${personPrincipal}, 'synthetic-ciphertext', 'active', now())
    `;

    const res = await call("key-1");

    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("STEP_UP_REQUIRED");
    expect(await revokedAt(OTHER_B)).toBeNull();
    expect(await auditCount()).toBe(0);
  });
});
