/**
 * `PUT /api/v1/channel-accounts/accounts/{id}/publish-authorization` through the
 * REAL route handlers against a real PostgreSQL (Issue #1712, ADR-0180 option
 * b) — WORLD 2 of the harness.
 *
 * Proves what the database-level suite cannot: the endpoint's guard and its
 * owner-assignment rule, the conditional step-up, the closed vocabulary of
 * refusals, the Idempotency-Key contract (a replay answers the stored body and
 * audits nothing more), the audit row at `warning` with no secret, the
 * uniform 404 of an unknown id and of another tenant's id, the marker shown on
 * the account, and the registration of a channel under an unauthorised bot
 * (`422 PARENT_NOT_PUBLISH_AUTHORIZED`).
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
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import {
  GET as listAccounts,
  POST as createAccountRoute
} from "../../src/pages/api/v1/channel-accounts/accounts/index";
import { GET as getAccount } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/index";
import { PUT as putPublishAuthorization } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/publish-authorization";
import { PUT as putCredential } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/credential";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 5) % 251)
).toString("base64")}`;
const PERMISSION = "channel_accounts.publish_authorizations.configure";

type Env = { tenantId: string; token: string; ownerTenantUserId: string };

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
};

let env: Env;
let keyCounter = 0;
let userCounter = 0;
let botCounter = 7_130_000_000;
const savedEnv: Record<string, string | undefined> = {};

function nextKey(): string {
  keyCounter += 1;

  return `idem-${keyCounter}-${crypto.randomUUID()}`;
}

const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<Env> {
  const loginIdentifier = "ca-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "CA Co",
      tenantCode: "ca-co",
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
  tenantId: string,
  label: string,
  permissionKeys: readonly string[],
  options: { enrolled?: boolean; steppedUp?: boolean } = {}
): Promise<{ token: string; tenantUserId: string }> {
  userCounter += 1;
  const sql = admin();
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
  const token = `ca-${tag}-${Math.random().toString(36).slice(2)}`;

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
        reason: "channel accounts fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

function call<T = unknown>(
  handler: Parameters<typeof invoke>[0],
  options: {
    method?: string;
    path: string;
    body?: unknown;
    params?: Record<string, string>;
    token?: string | null;
    idempotencyKey?: string | null;
    query?: string;
    tenantId?: string;
  }
) {
  const token = options.token === undefined ? env.token : options.token;
  const mutating = (options.method ?? "GET") !== "GET";
  const key =
    options.idempotencyKey === undefined && mutating
      ? nextKey()
      : options.idempotencyKey;
  const requestHeaders: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": options.tenantId ?? env.tenantId
  };

  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (key) requestHeaders["idempotency-key"] = key;

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers: requestHeaders,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-api-1140" }
  });
}

const BASE = "/api/v1/channel-accounts";

type PublishBody = {
  accountId: string;
  publishAuthorized: boolean;
  publishAuthorizedAt: string | null;
};

const authorize = (
  id: string,
  authorized: boolean,
  options: {
    token?: string | null;
    key?: string | null;
    tenantId?: string;
  } = {}
) =>
  call<PublishBody>(putPublishAuthorization, {
    method: "PUT",
    path: `${BASE}/accounts/${id}/publish-authorization`,
    params: { id },
    token: options.token,
    idempotencyKey: options.key,
    tenantId: options.tenantId,
    body: { authorized }
  });

async function seedBot(
  tenantId: string,
  status = "connected"
): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
    VALUES (${tenantId}, 'telegram', 'bot', ${String((botCounter += 1))}, 'bot',
            'bot_token', ${status})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const auditRows = async (id: string) =>
  (await admin()`
    SELECT severity, attributes, message FROM awcms_audit_events
    WHERE action = 'channel_accounts.account.publish_authorization_set'
      AND resource_id = ${id}
    ORDER BY created_at
  `) as {
    severity: string;
    attributes: Record<string, unknown>;
    message: string;
  }[];

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite(
  "channel_accounts publish authorisation HTTP surface (Issue #1712)",
  () => {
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

    test("no token is 401; a person without the permission is 403 and nothing changes", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const noRole = await seedUser(env.tenantId, "norole", []);

      expect((await authorize(bot, true, { token: null })).status).toBe(401);
      expect((await authorize(bot, true, { token: noRole.token })).status).toBe(
        403
      );

      const without = await seedUser(
        env.tenantId,
        "without",
        [
          "channel_accounts.accounts.read",
          "channel_accounts.accounts.create",
          "channel_accounts.credentials.manage",
          "channel_accounts.assignments.assign"
        ],
        { enrolled: true, steppedUp: true }
      );

      expect(
        (await authorize(bot, true, { token: without.token })).status
      ).toBe(403);
      expect(
        (
          (await admin()`
          SELECT publish_authorized FROM awcms_channel_accounts WHERE id = ${bot}
        `) as { publish_authorized: boolean }[]
        )[0]!.publish_authorized
      ).toBe(false);
      expect(await auditRows(bot)).toHaveLength(0);
    });

    test("a tenant administrator authorises and withdraws; the audit row is a warning with no secret; the account shows the marker", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const key = nextKey();
      const raised = await authorize(bot, true, { key });

      expect(raised.status).toBe(200);
      expect(raised.body.data).toMatchObject({
        accountId: bot,
        publishAuthorized: true
      });
      expect(raised.body.data!.publishAuthorizedAt).not.toBeNull();

      const audits = await auditRows(bot);

      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        severity: "warning",
        attributes: { authorized: true }
      });

      // A replay answers the stored body and audits nothing more.
      const replay = await authorize(bot, true, { key });

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(raised.body);
      expect(await auditRows(bot)).toHaveLength(1);

      // The same key with another body is a conflict and writes nothing.
      const conflict = await authorize(bot, false, { key });

      expect(conflict.status).toBe(409);

      // The state it already has, under a new key: 200, unchanged, no new audit.
      const again = await authorize(bot, true);

      expect(again.status).toBe(200);
      expect(again.body.data!.publishAuthorizedAt).toBe(
        raised.body.data!.publishAuthorizedAt
      );
      expect(await auditRows(bot)).toHaveLength(1);

      const shown = await call<{ publishAuthorized: boolean }>(getAccount, {
        path: `${BASE}/accounts/${bot}`,
        params: { id: bot }
      });

      expect(shown.body.data).toMatchObject({ publishAuthorized: true });

      const withdrawn = await authorize(bot, false);

      expect(withdrawn.status).toBe(200);
      expect(withdrawn.body.data).toEqual({
        accountId: bot,
        publishAuthorized: false,
        publishAuthorizedAt: null
      });
      expect(await auditRows(bot)).toHaveLength(2);
    });

    test("the vocabulary of refusals: pending bot 409, a non-bot 422, an unknown id and another tenant's bot are the SAME 404, a malformed request is 400", async () => {
      if (!handlerReady) return;

      const pending = await seedBot(env.tenantId, "pending");
      const device = (
        await call<{ id: string }>(createAccountRoute, {
          method: "POST",
          path: `${BASE}/accounts`,
          body: {
            provider: "starsender",
            accountKind: "device",
            authMode: "device_key",
            externalId: "dev-1712",
            displayName: "Device"
          }
        })
      ).body.data!.id;

      expect((await authorize(pending, true)).status).toBe(409);
      expect((await authorize(pending, true)).body.error?.code).toBe(
        "ACCOUNT_STATE_INVALID"
      );
      expect((await authorize(device, true)).status).toBe(422);
      expect((await authorize(device, true)).body.error?.code).toBe(
        "NOT_A_PUBLISHING_BOT"
      );

      const unknown = await authorize(crypto.randomUUID(), true);
      const tenant2 = crypto.randomUUID();

      await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${tenant2}, 'tg1712-other', 'Other')
    `;

      const foreign = await seedBot(tenant2);
      const crossTenant = await authorize(foreign, true);

      expect(unknown.status).toBe(404);
      expect(crossTenant.status).toBe(404);
      expect(crossTenant.body).toEqual(unknown.body);
      expect(
        (
          (await admin()`
          SELECT publish_authorized FROM awcms_channel_accounts WHERE id = ${foreign}
        `) as { publish_authorized: boolean }[]
        )[0]!.publish_authorized
      ).toBe(false);

      const bot = await seedBot(env.tenantId);
      const raw = (body: unknown, key: string | null = nextKey()) =>
        call(putPublishAuthorization, {
          method: "PUT",
          path: `${BASE}/accounts/${bot}/publish-authorization`,
          params: { id: bot },
          idempotencyKey: key,
          body
        });

      expect((await raw({ authorized: "yes" })).status).toBe(400);
      expect((await raw({})).status).toBe(400);
      expect((await raw({ authorized: true, extra: 1 })).status).toBe(400);
      expect((await raw({ authorized: true }, null)).status).toBe(400);
      expect(
        (
          await call(putPublishAuthorization, {
            method: "PUT",
            path: `${BASE}/accounts/not-a-uuid/publish-authorization`,
            params: { id: "not-a-uuid" },
            body: { authorized: true }
          })
        ).status
      ).toBe(400);
    });

    test("a holder with an MFA factor needs a fresh step-up; without a factor the permission alone is enough", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const keys = [PERMISSION, "channel_accounts.accounts.read"];
      const stale = await seedUser(env.tenantId, "stale", keys, {
        enrolled: true,
        steppedUp: false
      });
      const fresh = await seedUser(env.tenantId, "fresh", keys, {
        enrolled: true,
        steppedUp: true
      });
      const noFactor = await seedUser(env.tenantId, "nofactor", keys);

      for (const person of [stale, fresh, noFactor]) {
        await admin()`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind)
        VALUES (${env.tenantId}, ${bot}, ${person.tenantUserId}, 'owner')
      `;
      }

      const refused = await authorize(bot, true, { token: stale.token });

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("STEP_UP_REQUIRED");
      expect((await authorize(bot, true, { token: fresh.token })).status).toBe(
        200
      );
      expect(
        (await authorize(bot, false, { token: noFactor.token })).status
      ).toBe(200);
    });

    test("the holder must also be an OWNER of the bot: a colleague with the permission but no assignment gets the uniform 404", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const stranger = await seedUser(env.tenantId, "stranger", [
        PERMISSION,
        "channel_accounts.accounts.read"
      ]);
      const response = await authorize(bot, true, { token: stranger.token });
      const unknown = await authorize(crypto.randomUUID(), true, {
        token: stranger.token
      });

      expect(response.status).toBe(404);
      expect(response.body).toEqual(unknown.body);
      expect(await auditRows(bot)).toHaveLength(0);
    });

    test("an ASSIGNED bot needs an OWNER assignment: a viewer and an operator of it get the uniform 404 and nothing is written (the `owner` floor of the route)", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const keys = [PERMISSION, "channel_accounts.accounts.read"];
      const unknown = await authorize(crypto.randomUUID(), true, {
        token: (await seedUser(env.tenantId, "probe", keys)).token
      });

      for (const kind of ["viewer", "operator"] as const) {
        const person = await seedUser(env.tenantId, kind, keys);

        await admin()`
          INSERT INTO awcms_channel_account_assignments
            (tenant_id, account_id, tenant_user_id, kind)
          VALUES (${env.tenantId}, ${bot}, ${person.tenantUserId}, ${kind})
        `;

        const response = await authorize(bot, true, { token: person.token });

        expect(response.status, kind).toBe(404);
        expect(response.body, kind).toEqual(unknown.body);
      }

      expect(await auditRows(bot)).toHaveLength(0);
      expect(
        (
          (await admin()`
            SELECT publish_authorized AS on FROM awcms_channel_accounts
            WHERE id = ${bot}
          `) as { on: boolean }[]
        )[0]!.on
      ).toBe(false);

      // The control: the same person as an OWNER of the bot is let through.
      const owner = await seedUser(env.tenantId, "owner-of-bot", keys);

      await admin()`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind)
        VALUES (${env.tenantId}, ${bot}, ${owner.tenantUserId}, 'owner')
      `;
      expect((await authorize(bot, true, { token: owner.token })).status).toBe(
        200
      );
    });

    test("a TENANT-WIDE bot is visible to every holder of the permission whatever their assignment: the owner floor applies to assigned bots only (documented, not widened)", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const colleague = await seedUser(env.tenantId, "wide", [
        PERMISSION,
        "channel_accounts.accounts.read"
      ]);

      await admin()`
        UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide'
        WHERE id = ${bot}
      `;
      // No assignment at all, and the permission alone is enough: the account
      // is, by an administrator's choice, everyone's within the tenant. The
      // permission itself, the step-up and the audit row still apply.
      expect(
        (await authorize(bot, true, { token: colleague.token })).status
      ).toBe(200);
      expect(await auditRows(bot)).toHaveLength(1);
    });

    test("a scope-CONFINED caller cannot move the marker of a TENANT-WIDE bot (business_scope null), even as its owner: the uniform 404; the same person unconfined can", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const keys = [PERMISSION, "channel_accounts.accounts.read"];
      const confined = await seedUser(env.tenantId, "confined", keys);
      const free = await seedUser(env.tenantId, "free", keys);
      const office = (await admin()`
        SELECT id FROM awcms_offices WHERE tenant_id = ${env.tenantId} LIMIT 1
      `) as { id: string }[];

      for (const person of [confined, free]) {
        await admin()`
          INSERT INTO awcms_channel_account_assignments
            (tenant_id, account_id, tenant_user_id, kind)
          VALUES (${env.tenantId}, ${bot}, ${person.tenantUserId}, 'owner')
        `;
      }

      // Not tenant-wide-scoped: an office assignment confines the person.
      await admin()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id)
        VALUES (${env.tenantId}, ${confined.tenantUserId}, 'office',
                ${office[0]!.id}, ${env.ownerTenantUserId})
      `;

      const unknown = await authorize(crypto.randomUUID(), true, {
        token: confined.token
      });
      const refused = await authorize(bot, true, { token: confined.token });

      expect(refused.status).toBe(404);
      expect(refused.body).toEqual(unknown.body);
      expect(await auditRows(bot)).toHaveLength(0);
      expect((await authorize(bot, true, { token: free.token })).status).toBe(
        200
      );
    });

    test("a channel cannot be registered under a bot nobody authorised (422 PARENT_NOT_PUBLISH_AUTHORIZED); after the authorisation it can", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const register = () =>
        call<{ id: string; parentAccountId: string }>(createAccountRoute, {
          method: "POST",
          path: `${BASE}/accounts`,
          body: {
            provider: "telegram",
            accountKind: "channel",
            authMode: "bot_token",
            externalId: "@news_channel_1712",
            displayName: "News",
            parentAccountId: bot
          }
        });
      const refused = await register();

      expect(refused.status).toBe(422);
      expect(refused.body.error?.code).toBe("PARENT_NOT_PUBLISH_AUTHORIZED");

      expect((await authorize(bot, true)).status).toBe(200);

      const created = await register();

      expect(created.status).toBe(201);
      expect(created.body.data!.parentAccountId).toBe(bot);

      const listed = await call<{
        items: { id: string; publishAuthorized: boolean }[];
      }>(listAccounts, { path: `${BASE}/accounts` });

      expect(
        listed.body.data!.items.find((item) => item.id === bot)!
          .publishAuthorized
      ).toBe(true);
    });

    test("replacing the bot's credential through the API withdraws the marker and says so in the audit row", async () => {
      if (!handlerReady) return;

      const bot = await seedBot(env.tenantId);
      const holder = await seedUser(
        env.tenantId,
        "cred",
        [
          "channel_accounts.credentials.manage",
          "channel_accounts.accounts.read",
          PERMISSION
        ],
        { enrolled: true, steppedUp: true }
      );

      await admin()`
      INSERT INTO awcms_channel_account_assignments
        (tenant_id, account_id, tenant_user_id, kind)
      VALUES (${env.tenantId}, ${bot}, ${holder.tenantUserId}, 'owner')
    `;
      expect((await authorize(bot, true, { token: holder.token })).status).toBe(
        200
      );

      const written = await call(putCredential, {
        method: "PUT",
        path: `${BASE}/accounts/${bot}/credential`,
        params: { id: bot },
        token: holder.token,
        body: { secret: "7130999999:AAH-another-bot-token-0123456789" }
      });

      expect(written.status).toBe(200);
      expect(
        (
          (await admin()`
          SELECT publish_authorized FROM awcms_channel_accounts WHERE id = ${bot}
        `) as { publish_authorized: boolean }[]
        )[0]!.publish_authorized
      ).toBe(false);

      const audit = (await admin()`
      SELECT attributes FROM awcms_audit_events
      WHERE action = 'channel_accounts.credential.write' AND resource_id = ${bot}
    `) as { attributes: Record<string, unknown> }[];

      // Named without the word "authorization": the audit redactor treats a key
      // that contains it as a credential and would print [REDACTED].
      expect(audit[0]!.attributes).toMatchObject({
        publishMarkerCleared: true
      });
    });
  }
);
