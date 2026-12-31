/**
 * The provider app of a tenant (Issue #2358, sql/1410) through the REAL route
 * handlers against a real PostgreSQL: the guard (permission, MFA enrolment,
 * step-up, tenant-wide caller), idempotency and audit without the value, and
 * what each database role may do with the stored secret.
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
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resolveProviderApp } from "../../src/modules/channel-accounts/application/provider-app-credential";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import {
  DELETE as removeRoute,
  PUT as writeRoute
} from "../../src/pages/api/v1/channel-accounts/provider-apps/[provider]";

// Built at runtime: secret scanners read every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 11 + 9) % 251)
).toString("base64")}`;
/** The values written as app secrets; each must be found nowhere in clear. */
const FIRST = `canaryA${randomBytes(12).toString("hex")}`;
const SECOND = `canaryB${randomBytes(12).toString("hex")}`;
const APP_ID = "123456789012345";
const PERMISSION = "channel_accounts.provider_apps.configure";
const BASE = "/api/v1/channel-accounts/provider-apps";
const OTHER_TENANT = "a2358000-0000-4000-8000-00000000000b";

type Env = { tenantId: string; token: string; ownerTenantUserId: string };

type Envelope = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: unknown };
};

let env: Env;
let keyCounter = 0;
let userCounter = 0;
const savedEnv: Record<string, string | undefined> = {};

const admin = () => getHandlerAdminSql();

function nextKey(): string {
  keyCounter += 1;

  return `idem-app-${keyCounter}-${crypto.randomUUID()}`;
}

async function bootstrap(): Promise<Env> {
  const loginIdentifier = "app-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "PA Co",
      tenantCode: "pa-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  const login = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);

  const owner = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  return {
    tenantId,
    token: login.body.data.token,
    ownerTenantUserId: owner[0]!.id
  };
}

/** A person with exactly `permissionKeys`, an optional MFA factor and an aal1 or aal2 session. */
async function seedUser(
  label: string,
  permissionKeys: readonly string[],
  options: { enrolled?: boolean; steppedUp?: boolean } = {}
): Promise<{ token: string; tenantUserId: string }> {
  userCounter += 1;
  const sql = admin();
  const { tenantId } = env;
  const tag = `${label}-${userCounter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];
  const token = generateSessionToken();

  if (options.enrolled) {
    const principalId = await linkIdentityToPrincipal(
      sql,
      identity[0]!.id,
      `${tag}@example.com`
    );

    await sql`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, last_used_step,
         activated_at)
      VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())
    `;
  }

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at, stepped_up_at, stepped_up_method)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours',
            ${options.steppedUp ? "aal2" : "aal1"}, now(),
            ${options.steppedUp ? new Date() : null},
            ${options.steppedUp ? "totp" : null})
  `;

  if (permissionKeys.length > 0) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`})
      RETURNING id
    `) as { id: string }[];

    for (const key of permissionKeys) {
      const [moduleKey, activityCode, action] = key.split(".");
      const permission = (await sql`
        SELECT id FROM awcms_permissions
        WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
          AND action = ${action!}
      `) as { id: string }[];

      if (!permission[0]) {
        throw new Error(`fixture: permission ${key} is not in the catalogue`);
      }

      await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenantId}, ${role[0]!.id}, ${permission[0].id})
      `;
    }

    await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId: tenantUser[0]!.id,
        roleId: role[0]!.id,
        grantedByTenantUserId: null,
        reason: "provider app fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

const operator = () =>
  seedUser("operator", [PERMISSION], { enrolled: true, steppedUp: true });

function headers(token: string | null, key: string | null) {
  const result: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": env.tenantId
  };

  if (token) result.authorization = `Bearer ${token}`;
  if (key) result["idempotency-key"] = key;

  return result;
}

function write(
  token: string | null,
  body: unknown,
  options: { provider?: string; key?: string | null } = {}
) {
  const provider = options.provider ?? "instagram";

  return invoke<Envelope>(writeRoute, {
    method: "PUT",
    path: `${BASE}/${provider}`,
    params: { provider },
    headers: headers(
      token,
      options.key === undefined ? nextKey() : options.key
    ),
    body
  });
}

function remove(token: string, options: { key?: string } = {}) {
  return invoke<Envelope>(removeRoute, {
    method: "DELETE",
    path: `${BASE}/instagram`,
    params: { provider: "instagram" },
    headers: headers(token, options.key ?? nextKey())
  });
}

const appBody = (value: string, appId = APP_ID) => ({
  appId,
  appSecret: value
});

async function storedRows() {
  return (await admin()`
    SELECT p.provider, p.app_id, s.purpose, s.ciphertext, s.version,
           s.id AS secret_id
    FROM awcms_channel_provider_apps p
    JOIN awcms_channel_secrets s
      ON s.tenant_id = p.tenant_id AND s.id = p.secret_id
    WHERE p.tenant_id = ${env.tenantId}
  `) as {
    provider: string;
    app_id: string;
    purpose: string;
    ciphertext: string;
    version: number;
    secret_id: string;
  }[];
}

/** Runs `fn` as a database role with the tenant set, the way its job or the web would. */
async function asRole<T>(
  role: "awcms_app" | "awcms_worker" | "awcms_social_token",
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return (await admin().begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

    return fn(tx);
  })) as T;
}

/** The SQLSTATE a statement fails with, or `null` when it succeeded. */
async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "error");
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }
}

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: RING
} as unknown as NodeJS.ProcessEnv);
const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("the provider app of a tenant (Issue #2358, sql/1410)", () => {
  beforeAll(async () => {
    for (const name of [
      "CHANNEL_ACCOUNTS_ENABLED",
      "CHANNEL_SECRETS_ENCRYPTION_KEYS"
    ]) {
      savedEnv[name] = process.env[name];
    }

    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS = RING;
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS = RING;
    await resetHandlerDatabase();
    env = await bootstrap();
  });

  test("default deny: no session, no permission, no factor, no step-up, a confined caller", async () => {
    if (!handlerReady) return;

    const none = await seedUser("norole", [], {
      enrolled: true,
      steppedUp: true
    });
    const credentialsOnly = await seedUser(
      "credentials",
      ["channel_accounts.credentials.manage"],
      { enrolled: true, steppedUp: true }
    );
    const noFactor = await seedUser("nofactor", [PERMISSION]);
    const stale = await seedUser("stale", [PERMISSION], { enrolled: true });
    const confined = await operator();
    const office = (await admin()`
      SELECT id FROM awcms_offices WHERE tenant_id = ${env.tenantId} LIMIT 1
    `) as { id: string }[];

    await admin()`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id,
         granted_by_tenant_user_id)
      VALUES (${env.tenantId}, ${confined.tenantUserId}, 'office',
              ${office[0]!.id}, ${env.ownerTenantUserId})
    `;

    expect((await write(null, appBody(FIRST))).status).toBe(401);

    for (const [token, code] of [
      [none.token, "ACCESS_DENIED"],
      [credentialsOnly.token, "ACCESS_DENIED"],
      [noFactor.token, "MFA_ENROLMENT_REQUIRED"],
      [stale.token, "STEP_UP_REQUIRED"],
      [confined.token, "ACCESS_DENIED"]
    ] as const) {
      for (const response of [
        await write(token, appBody(FIRST)),
        await remove(token)
      ]) {
        expect(response.status).toBe(403);
        expect(response.body.error?.code).toBe(code);
      }
    }

    expect(await storedRows()).toHaveLength(0);
  });

  test("write, replay, conflict, replace and remove; the value is returned and recorded nowhere", async () => {
    if (!handlerReady) return;

    const person = await operator();
    const key = nextKey();
    const written = await write(person.token, appBody(FIRST), { key });

    expect(written.status).toBe(200);
    expect(written.body.data).toEqual({
      provider: "instagram",
      replaced: false,
      cipherVersion: 1
    });

    const replay = await write(person.token, appBody(FIRST), { key });

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(written.body);

    const conflict = await write(person.token, appBody(SECOND), { key });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

    const [first] = await storedRows();

    expect(first).toMatchObject({
      provider: "instagram",
      app_id: APP_ID,
      purpose: "provider_app_secret",
      version: 1
    });
    expect(first!.ciphertext).not.toContain(FIRST);

    const replaced = await write(person.token, appBody(SECOND, "987654321"));

    expect(replaced.body.data).toEqual({
      provider: "instagram",
      replaced: true,
      cipherVersion: 2
    });

    const rows = await storedRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      app_id: "987654321",
      version: 2,
      secret_id: first!.secret_id
    });

    const removeKey = nextKey();
    const removed = await remove(person.token, { key: removeKey });

    expect(removed.status).toBe(200);
    expect(removed.body.data).toEqual({
      provider: "instagram",
      removed: true
    });
    expect((await remove(person.token, { key: removeKey })).body).toEqual(
      removed.body
    );
    expect((await remove(person.token)).status).toBe(404);
    expect(await storedRows()).toHaveLength(0);

    const left = (await admin()`
      SELECT count(*)::int AS n FROM awcms_channel_secrets
      WHERE tenant_id = ${env.tenantId}
    `) as { n: number }[];

    expect(left[0]!.n).toBe(0);

    const audit = (await admin()`
      SELECT action, severity, message, attributes FROM awcms_audit_events
      WHERE tenant_id = ${env.tenantId}
        AND resource_type = 'channel_provider_app'
      ORDER BY created_at
    `) as { action: string; severity: string }[];

    expect(audit.map((row) => [row.action, row.severity])).toEqual([
      ["channel_accounts.provider_app.write", "warning"],
      ["channel_accounts.provider_app.write", "warning"],
      ["channel_accounts.provider_app.remove", "warning"]
    ]);

    const records = (await admin()`
      SELECT response_body FROM awcms_idempotency_keys
      WHERE tenant_id = ${env.tenantId}
    `) as unknown[];
    const everything = JSON.stringify([
      written.body,
      replay.body,
      conflict.body,
      replaced.body,
      removed.body,
      audit,
      records
    ]);

    expect(everything).not.toContain(FIRST);
    expect(everything).not.toContain(SECOND);
  });

  test("YouTube, an unknown field and a malformed value are refused without an echo", async () => {
    if (!handlerReady) return;

    const person = await operator();

    for (const [provider, body] of [
      ["youtube", appBody(FIRST)],
      ["instagram", { ...appBody(FIRST), note: "x" }],
      ["instagram", appBody(`${FIRST} with spaces`)],
      ["instagram", appBody(FIRST, "not-a-number")],
      ["instagram", { appId: APP_ID }]
    ] as const) {
      const refused = await write(person.token, body, { provider });

      expect(refused.status).toBe(400);
      expect(refused.body.error?.code).toBe("VALIDATION_ERROR");
      expect(JSON.stringify(refused.body)).not.toContain(FIRST);
    }

    expect(await storedRows()).toHaveLength(0);
  });

  test("only the token role reads the secret; it cannot change or delete it", async () => {
    if (!handlerReady || !ring.ok) return;

    const person = await operator();

    expect((await write(person.token, appBody(FIRST))).status).toBe(200);

    const [row] = await storedRows();
    const store = createKeyRingSecretStore(() => ring);
    const secretId = row!.secret_id;

    // The web role stores and erases, and cannot read the ciphertext.
    expect(
      await sqlState(() =>
        asRole(
          "awcms_app",
          env.tenantId,
          (tx) =>
            tx`SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${secretId}`
        )
      )
    ).toBe("42501");

    expect(
      await asRole("awcms_social_token", env.tenantId, (tx) =>
        resolveProviderApp(tx, store, env.tenantId, "instagram")
      )
    ).toEqual({ appId: APP_ID, appSecret: FIRST });

    expect(
      await asRole("awcms_social_token", env.tenantId, (tx) =>
        resolveProviderApp(tx, store, env.tenantId, "facebook")
      )
    ).toBeNull();

    // Under another tenant's context the row does not exist for the role.
    expect(
      await asRole("awcms_social_token", OTHER_TENANT, (tx) =>
        resolveProviderApp(tx, store, env.tenantId, "instagram")
      )
    ).toBeNull();

    for (const statement of [
      (tx: Bun.TransactionSQL) =>
        tx`UPDATE awcms_channel_provider_apps SET app_id = '1'`,
      (tx: Bun.TransactionSQL) => tx`DELETE FROM awcms_channel_provider_apps`,
      (tx: Bun.TransactionSQL) =>
        tx`UPDATE awcms_channel_secrets SET ciphertext = ciphertext
           WHERE id = ${secretId}`
    ]) {
      expect(
        await sqlState(() =>
          asRole("awcms_social_token", env.tenantId, statement)
        )
      ).toBe("42501");
    }

    // The delete policy does not show the row, so nothing is deleted.
    await asRole(
      "awcms_social_token",
      env.tenantId,
      (tx) => tx`DELETE FROM awcms_channel_secrets WHERE id = ${secretId}`
    );

    expect(await storedRows()).toHaveLength(1);

    // The worker's closed purpose list does not hold the app secret.
    expect(
      await asRole(
        "awcms_worker",
        env.tenantId,
        (tx) => tx`SELECT id FROM awcms_channel_secrets WHERE id = ${secretId}`
      )
    ).toHaveLength(0);
  });
});
