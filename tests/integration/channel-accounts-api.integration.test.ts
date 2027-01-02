/**
 * The `/api/v1/channel-accounts/*` surface, driven through the REAL route
 * handlers against a real PostgreSQL (Issue #1140, ADR-0148) — WORLD 2 of the
 * harness.
 *
 * What this proves that the service-level suite cannot:
 *
 *   * default-deny: no token is 401, a user with no role is 403 on every verb
 *     and writes nothing, and every guard BITES (a user holding every permission
 *     but one is refused that action);
 *   * the deployment switch answers 503 after authorization;
 *   * IDOR: an unknown id, another tenant's id and an unassigned account answer
 *     the same 404; a second tenant claiming an external id gets the same 409
 *     as a duplicate in its own tenant;
 *   * the credential endpoint: MFA enrolment required, step-up required for an
 *     enrolled holder, write-only, idempotent, and the canary never appears in a
 *     response, the audit log, the idempotency store or the database;
 *   * the OAuth start / callback fail closed.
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
import {
  generateMachineCredentialToken,
  hashMachineCredentialToken
} from "../../src/lib/auth/machine-credential-token";
import { toPostgresTextArray } from "../../src/modules/identity-access/application/machine-credential-directory";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { channelAccountsModule } from "../../src/modules/channel-accounts/module";
import { PROVIDER_MATRIX } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { GET as getProviders } from "../../src/pages/api/v1/channel-accounts/providers";
import {
  GET as listAccounts,
  POST as createAccount
} from "../../src/pages/api/v1/channel-accounts/accounts/index";
import {
  DELETE as deleteAccount,
  GET as getAccount,
  PATCH as patchAccount
} from "../../src/pages/api/v1/channel-accounts/accounts/[id]/index";
import { PUT as putCredential } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/credential";
import { POST as disconnectAccount } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/disconnect";
import { GET as getHealth } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/health";
import { PUT as putAccountConnection } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/connection";
import { GET as listCapabilities } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/capabilities/index";
import { PUT as putCapability } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/capabilities/[capability]";
import {
  GET as listAssignments,
  POST as postAssignment
} from "../../src/pages/api/v1/channel-accounts/accounts/[id]/assignments/index";
import { DELETE as removeAssignment } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/assignments/[assignmentId]";
import { PUT as putAccessMode } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/access-mode";
import { PUT as putPublishAuthorization } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/publish-authorization";
import { GET as listConnections } from "../../src/pages/api/v1/channel-accounts/connections/index";
import { POST as createPolicyRoute } from "../../src/pages/api/v1/access/policies/index";
import { POST as enablePolicy } from "../../src/pages/api/v1/access/policies/[id]/enable";
import {
  overrideRiskAcknowledgementCatalogueForTests,
  resolveRiskAcknowledgement
} from "../../src/modules/channel-accounts/domain/risk-acknowledgements";
import { rekeyChannelSecretsForTenant } from "../../src/modules/channel-accounts/application/secret-rekey";
import {
  recordAccountHealth,
  writeAccountCredential
} from "../../src/modules/channel-accounts/application/account-directory";
import { setAccountConnection } from "../../src/modules/channel-accounts/application/account-connection-directory";
import {
  createKeyRingSecretStore,
  defaultSecretStore
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { POST as revokeConnection } from "../../src/pages/api/v1/channel-accounts/connections/[id]/revoke";
import {
  GET as listRiskAcknowledgementsRoute,
  POST as acknowledgeRiskRoute
} from "../../src/pages/api/v1/channel-accounts/risk-acknowledgements/index";
import { POST as attestDeviceRoute } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/attest-device";
import { POST as releaseClaimRoute } from "../../src/pages/api/v1/channel-accounts/claims/release";
import { POST as createWebhookSubscriptionRoute } from "../../src/pages/api/v1/channel-accounts/accounts/[id]/webhook-subscription";
import { POST as revokeRiskAcknowledgementRoute } from "../../src/pages/api/v1/channel-accounts/risk-acknowledgements/[id]/revoke";
import { createInstagramOAuthAdapter } from "../../src/modules/social-publishing/infrastructure/instagram-oauth";
import {
  clearChannelOAuthAdaptersForTests,
  registerChannelOAuthAdapter
} from "../../src/modules/channel-accounts/application/oauth-adapter-registry";
import { POST as startOAuth } from "../../src/pages/api/v1/channel-accounts/connections/oauth/start";
import { GET as oauthCallback } from "../../src/pages/api/v1/channel-accounts/connections/oauth/callback";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const CANARY = `CANARY-${randomBytes(10).toString("hex")}`;
const RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 11 + 9) % 251)
).toString("base64")}`;

type Env = { tenantId: string; token: string; ownerTenantUserId: string };

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
};

type Account = {
  id: string;
  accessMode: string;
  status: string;
  hasCredential: boolean;
  externalId: string;
};

let env: Env;
let keyCounter = 0;
let userCounter = 0;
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
        reason: "channel accounts fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

const ALL_PERMISSIONS = (channelAccountsModule.permissions ?? []).map(
  (permission) =>
    `channel_accounts.${permission.activityCode}.${permission.action}`
);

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

/** A stable all-digit id for a fixture name (the shape a Facebook page id has). */
function numericId(name: string): string {
  let hash = 7;

  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;

  return String(Math.abs(hash)).padStart(8, "1");
}

/**
 * Registers an account through the API and, unless `open: false`, switches it
 * to `tenant_wide` (#1215 M-c). A new account starts `assigned` to its creator,
 * so every older test that registers as one person and then drives the account
 * as another would otherwise see the uniform 404. The tests of the mode itself
 * pass `open: false`.
 */
async function register(
  externalId: string,
  token?: string | null,
  extra: Record<string, unknown> = {},
  tenantId?: string,
  options: { open?: boolean } = {}
) {
  const response = await call<Account>(createAccount, {
    method: "POST",
    path: `${BASE}/accounts`,
    token,
    tenantId,
    body: {
      provider: "starsender",
      accountKind: "device",
      authMode: "device_key",
      externalId,
      displayName: `Device ${externalId}`,
      ...extra
    }
  });

  if (options.open !== false && response.status === 201 && response.body.data) {
    await admin()`
      UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide'
      WHERE id = ${response.body.data.id}
    `;
  }

  return response;
}

function credential(
  id: string,
  secret: string,
  token?: string | null,
  key?: string | null,
  extra: Record<string, unknown> = {}
) {
  return call<{ replaced: boolean; cipherVersion: number }>(putCredential, {
    method: "PUT",
    path: `${BASE}/accounts/${id}/credential`,
    params: { id },
    token,
    idempotencyKey: key,
    body: { secret, ...extra }
  });
}

async function everythingPersisted(): Promise<string> {
  const rows = (await admin()`
    SELECT to_jsonb(t)::text AS row FROM awcms_channel_accounts t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_secrets t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_provider_connections t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_oauth_states t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_audit_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("channel_accounts HTTP surface (Issue #1140)", () => {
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

  test("default-deny: no token is 401; a user with no role is 403 on every verb and writes nothing", async () => {
    if (!handlerReady) return;

    const noRole = await seedUser(env.tenantId, "norole", []);
    const created = (await register("deny-dev")).body.data!;
    const id = created.id;

    expect(
      (await call(listAccounts, { path: `${BASE}/accounts`, token: null }))
        .status
    ).toBe(401);

    const attempts = [
      call(getProviders, { path: `${BASE}/providers`, token: noRole.token }),
      call(listAccounts, { path: `${BASE}/accounts`, token: noRole.token }),
      register("denied-dev", noRole.token),
      call(getAccount, {
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token: noRole.token
      }),
      call(patchAccount, {
        method: "PATCH",
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token: noRole.token,
        body: { displayName: "Hacked" }
      }),
      call(deleteAccount, {
        method: "DELETE",
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token: noRole.token
      }),
      credential(id, "device-key-value-1", noRole.token),
      call(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${id}/disconnect`,
        params: { id },
        token: noRole.token
      }),
      call(getHealth, {
        path: `${BASE}/accounts/${id}/health`,
        params: { id },
        token: noRole.token
      }),
      call(listCapabilities, {
        path: `${BASE}/accounts/${id}/capabilities`,
        params: { id },
        token: noRole.token
      }),
      call(putCapability, {
        method: "PUT",
        path: `${BASE}/accounts/${id}/capabilities/reply`,
        params: { id, capability: "reply" },
        token: noRole.token,
        body: { state: "denied" }
      }),
      call(listAssignments, {
        path: `${BASE}/accounts/${id}/assignments`,
        params: { id },
        token: noRole.token
      }),
      call(postAssignment, {
        method: "POST",
        path: `${BASE}/accounts/${id}/assignments`,
        params: { id },
        token: noRole.token,
        body: { tenantUserId: noRole.tenantUserId, kind: "owner" }
      }),
      call(listConnections, {
        path: `${BASE}/connections`,
        token: noRole.token
      }),
      call(startOAuth, {
        method: "POST",
        path: `${BASE}/connections/oauth/start`,
        token: noRole.token,
        body: { provider: "facebook", scopes: [] }
      }),
      call(oauthCallback, {
        path: `${BASE}/connections/oauth/callback`,
        query: "state=x",
        token: noRole.token
      })
    ];

    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(403);
    }

    const rows = (await admin()`
      SELECT count(*)::int AS n FROM awcms_channel_accounts
      WHERE tenant_id = ${env.tenantId}
    `) as { n: number }[];

    expect(rows[0]!.n).toBe(1);
  });

  describe("every guard bites (seeded AND enforced)", () => {
    const actions: [
      string,
      (id: string, token: string) => Promise<{ status: number }>
    ][] = [
      [
        "channel_accounts.accounts.read",
        (id, token) =>
          call(getAccount, {
            path: `${BASE}/accounts/${id}`,
            params: { id },
            token
          })
      ],
      [
        "channel_accounts.accounts.create",
        (_id, token) => register("guard-new", token)
      ],
      [
        "channel_accounts.accounts.revoke",
        (id, token) =>
          call(disconnectAccount, {
            method: "POST",
            path: `${BASE}/accounts/${id}/disconnect`,
            params: { id },
            token
          })
      ],
      [
        "channel_accounts.capabilities.configure",
        (id, token) =>
          call(putCapability, {
            method: "PUT",
            path: `${BASE}/accounts/${id}/capabilities/reply`,
            params: { id, capability: "reply" },
            token,
            body: { state: "denied" }
          })
      ],
      [
        "channel_accounts.assignments.assign",
        (id, token) =>
          call(postAssignment, {
            method: "POST",
            path: `${BASE}/accounts/${id}/assignments`,
            params: { id },
            token,
            body: { tenantUserId: crypto.randomUUID(), kind: "viewer" }
          })
      ],
      [
        "channel_accounts.risk_acknowledgements.read",
        (_id, token) =>
          call(listRiskAcknowledgementsRoute, {
            path: `${BASE}/risk-acknowledgements`,
            query: "provider=starsender",
            token
          })
      ],
      [
        "channel_accounts.risk_acknowledgements.create",
        (_id, token) =>
          call(acknowledgeRiskRoute, {
            method: "POST",
            path: `${BASE}/risk-acknowledgements`,
            token,
            body: { provider: "starsender", textVersion: "any" }
          })
      ],
      [
        "channel_accounts.risk_acknowledgements.revoke",
        (_id, token) => {
          const ackId = crypto.randomUUID();

          return call(revokeRiskAcknowledgementRoute, {
            method: "POST",
            path: `${BASE}/risk-acknowledgements/${ackId}/revoke`,
            params: { id: ackId },
            token
          });
        }
      ],
      [
        // Issue #1143.
        "channel_accounts.webhooks.configure",
        (id, token) =>
          call(createWebhookSubscriptionRoute, {
            method: "POST",
            path: `${BASE}/accounts/${id}/webhook-subscription`,
            params: { id },
            token,
            body: { appSecret: "0123456789abcdef0123456789abcdef" }
          })
      ],
      [
        // Issue #1712: the "may publish" marker of a Telegram bot. The account
        // here is not a bot, so "allowed" is a 422 of its own, past the guard.
        "channel_accounts.publish_authorizations.configure",
        (id, token) =>
          call(putPublishAuthorization, {
            method: "PUT",
            path: `${BASE}/accounts/${id}/publish-authorization`,
            params: { id },
            token,
            body: { authorized: true }
          })
      ]
    ];

    test("the table covers every permission but the credential one (tested below)", () => {
      expect(actions.map(([key]) => key).sort()).toEqual(
        ALL_PERMISSIONS.filter(
          (key) =>
            key !== "channel_accounts.credentials.manage" &&
            // MFA enrolment, step-up and tenant-wide caller (Issue #2358):
            // channel-provider-apps.integration.test.ts.
            key !== "channel_accounts.provider_apps.configure" &&
            // PLATFORM + MFA enrolment (ADR-0170, audit L3): its own test below.
            key !== "channel_accounts.account_claims.revoke"
        ).sort()
      );
    });

    // Issue #1143 review M-1: a signed Meta webhook subscription can change
    // WABA-level state, so it ALSO needs the two permissions governing it.
    const ALSO_REQUIRED: Record<string, readonly string[]> = {
      "channel_accounts.webhooks.configure": [
        "whatsapp_delivery.meta_templates.configure",
        "whatsapp_delivery.meta_signals.configure"
      ]
    };

    for (const [permission, run] of actions) {
      test(`${permission}: refused without it, allowed with only it`, async () => {
        if (!handlerReady) return;

        const id = (await register("guard-dev")).body.data!.id;
        const extra = ALSO_REQUIRED[permission] ?? [];
        const without = await seedUser(env.tenantId, "without", [
          ...ALL_PERMISSIONS.filter((key) => key !== permission),
          ...extra
        ]);
        const only = await seedUser(env.tenantId, "only", [
          permission,
          ...extra
        ]);

        if (extra.length > 0) {
          // ...and the permission ALONE is not enough (review M-1, T3).
          const bare = await seedUser(env.tenantId, "bare", [permission]);

          expect((await run(id, bare.token)).status).toBe(403);
        }

        expect((await run(id, without.token)).status).toBe(403);
        // "Allowed" means: past authorization. The action itself may then be a
        // 4xx/2xx of its own, but never the authorization refusal.
        expect((await run(id, only.token)).status).not.toBe(403);
      });
    }
  });

  test("#1143 M-1 (T3): owning ONE Meta number is not enough; a webhook needs the owner assignment on its WABA container too", async () => {
    if (!handlerReady) return;

    const waba = (await admin()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status)
      VALUES (${env.tenantId}, 'whatsapp_cloud', 'waba', '3000000003', 'waba',
              'api_token', 'connected')
      RETURNING id
    `) as { id: string }[];
    const number = (await admin()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status, parent_account_id)
      VALUES (${env.tenantId}, 'whatsapp_cloud', 'waba_phone_number',
              '8880000000001', 'number', 'api_token', 'connected',
              ${waba[0]!.id})
      RETURNING id
    `) as { id: string }[];
    const holder = await seedUser(env.tenantId, "t3", [
      "channel_accounts.webhooks.configure",
      "whatsapp_delivery.meta_templates.configure",
      "whatsapp_delivery.meta_signals.configure"
    ]);
    const other = await seedUser(env.tenantId, "t3-other", []);
    const subscribe = () =>
      call(createWebhookSubscriptionRoute, {
        method: "POST",
        path: `${BASE}/accounts/${number[0]!.id}/webhook-subscription`,
        params: { id: number[0]!.id },
        token: holder.token,
        body: { appSecret: "0123456789abcdef0123456789abcdef" }
      });
    const assign = (accountId: string, tenantUserId: string) => admin()`
      INSERT INTO awcms_channel_account_assignments
        (tenant_id, account_id, tenant_user_id, kind)
      VALUES (${env.tenantId}, ${accountId}, ${tenantUserId}, 'owner')
    `;

    // The holder owns the NUMBER; the WABA container belongs to someone else.
    await assign(number[0]!.id, holder.tenantUserId);
    await assign(waba[0]!.id, other.tenantUserId);

    const refused = await subscribe();

    expect(refused.status).toBe(404);
    expect(
      (
        (await admin()`
          SELECT count(*)::int AS n FROM awcms_channel_webhook_subscriptions
        `) as { n: number }[]
      )[0]!.n
    ).toBe(0);

    // Owning the container as well: allowed.
    await assign(waba[0]!.id, holder.tenantUserId);

    expect((await subscribe()).status).toBe(201);
  });

  test("the deployment switch answers 503 after authorization, and nothing is written", async () => {
    if (!handlerReady) return;

    process.env.CHANNEL_ACCOUNTS_ENABLED = "false";

    const noRole = await seedUser(env.tenantId, "norole", []);
    const off = await register("off-dev");

    expect(off.status).toBe(503);
    expect(off.body.error?.code).toBe("CHANNEL_ACCOUNTS_DISABLED");
    // An unauthorised caller learns nothing about the switch.
    expect((await register("off-dev", noRole.token)).status).toBe(403);

    const rows = (await admin()`
      SELECT count(*)::int AS n FROM awcms_channel_accounts
    `) as { n: number }[];

    expect(rows[0]!.n).toBe(0);
  });

  test("the provider matrix is served, with LinkedIn member data barred and not registrable", async () => {
    if (!handlerReady) return;

    const response = await call<{
      matrixVersion: number;
      providers: {
        provider: string;
        registrable: boolean;
        phase: string | null;
        accountKinds: { kind: string; deniedCapabilities: string[] }[];
        capabilityCells: Record<string, string>;
      }[];
    }>(getProviders, { path: `${BASE}/providers` });

    expect(response.status).toBe(200);

    const member = response.body.data!.providers.find(
      (p) => p.provider === "linkedin_member"
    )!;

    expect(member.registrable).toBe(false);
    expect(member.capabilityCells.leads).toBe("barred");

    // What a KIND cannot do is served too: the cell belongs to the provider.
    const tiktok = response.body.data!.providers.find(
      (p) => p.provider === "tiktok"
    )!;

    expect(
      Object.fromEntries(
        tiktok.accountKinds.map((k) => [k.kind, k.deniedCapabilities])
      )
    ).toEqual({
      creator_account: ["reply", "dm", "inbound", "comments"],
      business_account: ["publish"]
    });

    // A phase-gated provider (Issue #1152) is served with its phase and is
    // never registrable; an admitted one has a null phase.
    const providers = response.body.data!.providers;
    const x = providers.find((p) => p.provider === "x")!;

    expect(x).toMatchObject({ registrable: false, phase: "P3" });
    expect(providers.find((p) => p.provider === "reddit")!.phase).toBe("P4");
    expect(providers.find((p) => p.provider === "facebook")!.phase).toBeNull();
  });

  describe("registration", () => {
    test("creates a pending account; a malformed or credential-shaped body is refused without echo", async () => {
      if (!handlerReady) return;

      const ok = await register("reg-dev");

      expect(ok.status).toBe(201);
      expect(ok.body.data).toMatchObject({
        status: "pending",
        hasCredential: false
      });
      expect(JSON.stringify(ok.body)).not.toMatch(
        /secret_id|secretId|ciphertext/
      );

      const bad = await register("reg-dev-2", undefined, { token: CANARY });

      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).not.toContain(CANARY);

      expect(
        (await register("reg-dev-3", undefined, { provider: "ghost" })).status
      ).toBe(422);
      expect(
        (
          await register("reg-dev-4", undefined, {
            provider: "linkedin_member",
            accountKind: "member",
            authMode: "oauth2"
          })
        ).body.error?.code
      ).toBe("PROVIDER_NOT_REGISTRABLE");
    });

    test("a duplicate external account is 409, and another tenant's claim gets the identical answer", async () => {
      if (!handlerReady) return;

      await register("claimed-dev");

      const same = await register("claimed-dev");

      // A second tenant with its own administrator.
      const sql = admin();
      const tenant2 = crypto.randomUUID();

      await sql`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant2}, 'ca-two', 'CA Two')
      `;

      const admin2 = await seedUser(tenant2, "admin2", ALL_PERMISSIONS);
      const other = await register("claimed-dev", admin2.token, {}, tenant2);

      expect(same.status).toBe(409);
      expect(other.status).toBe(409);
      expect(other.body.error).toEqual(same.body.error);
      expect(other.body.error?.code).toBe("ACCOUNT_ALREADY_REGISTERED");

      // No account was created for the claimant, and it cannot list the original.
      const listed = await call<{ items: Account[] }>(listAccounts, {
        path: `${BASE}/accounts`,
        token: admin2.token,
        tenantId: tenant2
      });

      expect(listed.body.data!.items).toHaveLength(0);
    });

    test("an Idempotency-Key is required, replays the stored 201, and conflicts on a different request", async () => {
      if (!handlerReady) return;

      expect((await register("idem-dev", env.token)).status).toBe(201);

      const body = {
        provider: "starsender",
        accountKind: "device",
        authMode: "device_key",
        externalId: "idem-dev-2",
        displayName: "Idem 2"
      };
      const key = nextKey();
      const first = await call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body,
        idempotencyKey: key
      });
      const replay = await call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body,
        idempotencyKey: key
      });
      const conflict = await call(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body: { ...body, displayName: "Different" },
        idempotencyKey: key
      });
      const missing = await call(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body,
        idempotencyKey: null
      });

      expect(first.status).toBe(201);
      expect(replay.status).toBe(201);
      expect(replay.body.data!.id).toBe(first.body.data!.id);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(missing.status).toBe(400);
      expect(missing.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
    });
  });

  describe("per-account access (IDOR, assignment and uniform 404)", () => {
    test("an unknown id, another tenant's id and an unassigned account are the same 404", async () => {
      if (!handlerReady) return;

      const id = (
        await register("idor-dev", undefined, {}, undefined, { open: false })
      ).body.data!.id;
      const sql = admin();
      const tenant2 = crypto.randomUUID();

      await sql`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant2}, 'ca-idor', 'CA Idor')
      `;

      const foreign = await seedUser(tenant2, "foreign", ALL_PERMISSIONS);
      const colleague = await seedUser(env.tenantId, "colleague", [
        "channel_accounts.accounts.read"
      ]);

      const read = (token: string, tenantId: string, target: string) =>
        call(getAccount, {
          path: `${BASE}/accounts/${target}`,
          params: { id: target },
          token,
          tenantId
        });

      const unknown = await read(env.token, env.tenantId, crypto.randomUUID());
      const foreignRead = await read(foreign.token, tenant2, id);

      expect(unknown.status).toBe(404);
      expect(foreignRead.status).toBe(404);
      expect(foreignRead.body).toEqual(unknown.body);

      // `assigned` is the default (#1215 M-c): the creator owns it and a reader
      // who is not an assignee does not see it...
      expect((await read(colleague.token, env.tenantId, id)).status).toBe(404);
      expect((await read(env.token, env.tenantId, id)).status).toBe(200);

      // ...until an administrator opens it on purpose...
      const open = await call(putAccessMode, {
        method: "PUT",
        path: `${BASE}/accounts/${id}/access-mode`,
        params: { id },
        body: { mode: "tenant_wide" }
      });

      expect(open.status).toBe(200);
      expect((await read(colleague.token, env.tenantId, id)).status).toBe(200);

      // ...and closes it again: only its assignee and the assignment manager.
      const close = await call(putAccessMode, {
        method: "PUT",
        path: `${BASE}/accounts/${id}/access-mode`,
        params: { id },
        body: { mode: "assigned" }
      });

      expect(close.status).toBe(200);

      const hidden = await read(colleague.token, env.tenantId, id);

      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual(unknown.body);
      expect((await read(env.token, env.tenantId, id)).status).toBe(200);

      const colleagueList = await call<{ items: Account[] }>(listAccounts, {
        path: `${BASE}/accounts`,
        token: colleague.token
      });

      expect(colleagueList.body.data!.items).toHaveLength(0);

      // A person of another tenant cannot be assigned.
      const crossTenant = await call(postAssignment, {
        method: "POST",
        path: `${BASE}/accounts/${id}/assignments`,
        params: { id },
        body: { tenantUserId: foreign.tenantUserId, kind: "viewer" }
      });

      expect(crossTenant.status).toBe(422);
    });

    test("a non-uuid id is a 400, never a query", async () => {
      if (!handlerReady) return;

      const response = await call(getAccount, {
        path: `${BASE}/accounts/not-a-uuid`,
        params: { id: "not-a-uuid" }
      });

      expect(response.status).toBe(400);
    });
  });

  describe("the credential endpoint", () => {
    async function holder(options: { enrolled: boolean; steppedUp: boolean }) {
      return seedUser(
        env.tenantId,
        "cred",
        [
          "channel_accounts.credentials.manage",
          "channel_accounts.accounts.read"
        ],
        options
      );
    }

    test("a holder with no MFA factor is refused at the chokepoint, and nothing is stored", async () => {
      if (!handlerReady) return;

      const id = (await register("cred-dev")).body.data!.id;
      const noFactor = await holder({ enrolled: false, steppedUp: false });
      const response = await credential(id, CANARY, noFactor.token);

      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain(CANARY);
      expect(await everythingPersisted()).not.toContain(CANARY);
    });

    test("an enrolled holder without a fresh step-up is refused; with one it is stored and never echoed", async () => {
      if (!handlerReady) return;

      const id = (await register("cred-dev")).body.data!.id;
      const stale = await holder({ enrolled: true, steppedUp: false });
      const fresh = await holder({ enrolled: true, steppedUp: true });

      const refused = await credential(id, CANARY, stale.token);

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("STEP_UP_REQUIRED");

      const key = nextKey();
      const written = await credential(id, CANARY, fresh.token, key);

      expect(written.status).toBe(200);
      expect(written.body.data).toEqual({ replaced: false, cipherVersion: 1 });
      expect(JSON.stringify(written.body)).not.toContain(CANARY);

      // Replay with the same key and body: the stored answer, not a second write.
      const replay = await credential(id, CANARY, fresh.token, key);

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(written.body);

      // The same key with a different credential is a conflict (and stores nothing).
      const conflict = await credential(id, `${CANARY}-2`, fresh.token, key);

      expect(conflict.status).toBe(409);
      expect(JSON.stringify(conflict.body)).not.toContain(CANARY);

      // Replacing is a new request: same reference, version 2.
      const replaced = await credential(id, `${CANARY}-3`, fresh.token);

      expect(replaced.body.data).toEqual({ replaced: true, cipherVersion: 2 });

      // The account says only that a credential exists.
      const view = await call<Account>(getAccount, {
        path: `${BASE}/accounts/${id}`,
        params: { id }
      });

      expect(view.body.data!.hasCredential).toBe(true);

      // The canary is nowhere: not in a response, a row, the audit log or the idempotency store.
      const persisted = await everythingPersisted();

      expect(persisted).not.toContain(CANARY);

      const audit = (await admin()`
        SELECT severity, action, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE action = 'channel_accounts.credential.write'
        ORDER BY created_at
      `) as { severity: string; action: string; attributes: string }[];

      expect(audit.length).toBe(2);
      expect(audit.every((row) => row.severity === "warning")).toBe(true);
    });

    test("an unknown field, a short value and a missing key are refused without echoing the value", async () => {
      if (!handlerReady) return;

      const id = (await register("cred-dev")).body.data!.id;
      const fresh = await holder({ enrolled: true, steppedUp: true });
      const extra = await credential(id, CANARY, fresh.token, undefined, {
        token: CANARY
      });
      const short = await credential(id, "short", fresh.token);
      const noKey = await credential(id, CANARY, fresh.token, null);

      expect(extra.status).toBe(400);
      expect(short.status).toBe(400);
      expect(noKey.status).toBe(400);

      for (const response of [extra, short, noKey]) {
        expect(JSON.stringify(response.body)).not.toContain(CANARY);
      }
    });

    test("without a key ring the endpoint fails closed with 503 and writes nothing", async () => {
      if (!handlerReady) return;

      const id = (await register("cred-dev")).body.data!.id;
      const fresh = await holder({ enrolled: true, steppedUp: true });

      delete process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS;

      const response = await credential(id, CANARY, fresh.token);

      expect(response.status).toBe(503);
      expect(response.body.error?.code).toBe("SECRET_STORE_UNAVAILABLE");

      const rows = (await admin()`
        SELECT count(*)::int AS n FROM awcms_channel_secrets
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(0);
    });

    test("an OAuth account has no credential of its own", async () => {
      if (!handlerReady) return;

      // Insert a connection + oauth account directly (the connector flow is covered elsewhere).
      const sql = admin();
      const connection = (await sql`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${env.tenantId}, 'facebook', 'oauth2', 'active') RETURNING id
      `) as { id: string }[];
      const account = (await sql`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, access_mode)
        VALUES (${env.tenantId}, 'facebook', 'page', '10000001', 'Page 1',
                'oauth2', ${connection[0]!.id}, 'tenant_wide') RETURNING id
      `) as { id: string }[];
      const fresh = await holder({ enrolled: true, steppedUp: true });
      const response = await credential(account[0]!.id, CANARY, fresh.token);

      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe("CREDENTIAL_NOT_APPLICABLE");
    });
  });

  describe("lifecycle", () => {
    test("disconnect revokes the account and erases its credential; delete is terminal and releases the id", async () => {
      if (!handlerReady) return;

      const id = (await register("life-dev")).body.data!.id;
      const fresh = await seedUser(
        env.tenantId,
        "lifecred",
        ["channel_accounts.credentials.manage"],
        { enrolled: true, steppedUp: true }
      );

      await credential(id, CANARY, fresh.token);

      const secrets = async () =>
        (
          (await admin()`SELECT count(*)::int AS n FROM awcms_channel_secrets`) as {
            n: number;
          }[]
        )[0]!.n;

      expect(await secrets()).toBe(1);

      const disconnected = await call<{
        account: Account;
        credentialErased: boolean;
      }>(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${id}/disconnect`,
        params: { id }
      });

      expect(disconnected.status).toBe(200);
      expect(disconnected.body.data!.account).toMatchObject({
        status: "revoked",
        hasCredential: false
      });
      expect(disconnected.body.data!.credentialErased).toBe(true);
      expect(await secrets()).toBe(0);

      const again = await call(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${id}/disconnect`,
        params: { id }
      });

      expect(again.status).toBe(409);

      const deleted = await call(deleteAccount, {
        method: "DELETE",
        path: `${BASE}/accounts/${id}`,
        params: { id }
      });

      expect(deleted.status).toBe(200);
      expect(
        (
          await call(getAccount, {
            path: `${BASE}/accounts/${id}`,
            params: { id }
          })
        ).status
      ).toBe(404);
      // The id can be registered again.
      expect((await register("life-dev")).status).toBe(201);
    });

    test("a connected account cannot be deleted; high-risk actions are audited at warning without external ids", async () => {
      if (!handlerReady) return;

      const id = (await register("warn-dev")).body.data!.id;

      // A StarSender device cannot be connected without an active risk
      // acknowledgement (sql/340): record the owner's, as the fixture of a tenant
      // that has accepted the risk.
      await admin()`
        INSERT INTO awcms_channel_provider_risk_acknowledgements
          (tenant_id, provider, tenant_user_id, text_version, text_sha256)
        VALUES (${env.tenantId}, 'starsender', ${env.ownerTenantUserId},
                'fixture-v1', ${"0".repeat(64)})
      `;
      await admin()`
        UPDATE awcms_channel_accounts SET status = 'connected', connected_at = now()
        WHERE id = ${id}
      `;

      const refused = await call(deleteAccount, {
        method: "DELETE",
        path: `${BASE}/accounts/${id}`,
        params: { id }
      });

      expect(refused.status).toBe(409);

      await call(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${id}/disconnect`,
        params: { id }
      });

      const audit = (await admin()`
        SELECT action, severity, attributes::text AS attributes, message
        FROM awcms_audit_events WHERE module_key = 'channel_accounts'
      `) as {
        action: string;
        severity: string;
        attributes: string | null;
        message: string;
      }[];
      const disconnect = audit.find(
        (row) => row.action === "channel_accounts.account.disconnect"
      )!;

      expect(disconnect.severity).toBe("warning");

      for (const row of audit) {
        expect(`${row.attributes} ${row.message}`).not.toContain("warn-dev");
      }
    });
  });

  // Issue #1154, owner decision 2027-01-02.
  describe("step-up to register and to disconnect", () => {
    const PERMISSIONS = [
      "channel_accounts.accounts.read",
      "channel_accounts.accounts.create",
      "channel_accounts.accounts.revoke",
      "channel_accounts.assignments.assign"
    ];

    async function snapshot(): Promise<string> {
      const rows = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_channel_accounts t
        UNION ALL
        SELECT to_jsonb(t)::text FROM awcms_channel_provider_connections t
        UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_secrets t
        UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
        UNION ALL
        SELECT to_jsonb(t)::text FROM awcms_audit_events t
        WHERE module_key = 'channel_accounts'
      `) as { row: string }[];

      return rows
        .map(({ row }) => row)
        .sort()
        .join("\n");
    }

    async function seedConnected(): Promise<{
      connectionId: string;
      accountId: string;
    }> {
      const connection = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${env.tenantId}, 'facebook', 'oauth2', 'active') RETURNING id
      `) as { id: string }[];
      const account = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, access_mode)
        VALUES (${env.tenantId}, 'facebook', 'page', '10000042', 'Page',
                'oauth2', ${connection[0]!.id}, 'tenant_wide') RETURNING id
      `) as { id: string }[];

      return { connectionId: connection[0]!.id, accountId: account[0]!.id };
    }

    const disconnect = (id: string, token: string, key?: string) =>
      call(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${id}/disconnect`,
        params: { id },
        token,
        idempotencyKey: key
      });
    const remove = (id: string, token: string) =>
      call(deleteAccount, {
        method: "DELETE",
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token
      });
    const revoke = (id: string, token: string) =>
      call(revokeConnection, {
        method: "POST",
        path: `${BASE}/connections/${id}/revoke`,
        params: { id },
        token
      });

    test("an enrolled person without a fresh step-up is refused to register, disconnect, delete and revoke, and nothing is written", async () => {
      if (!handlerReady) return;

      const pending = (await register("stepup-pending")).body.data!.id;
      const { connectionId, accountId } = await seedConnected();
      const noStepUp = await seedUser(env.tenantId, "su-none", PERMISSIONS, {
        enrolled: true,
        steppedUp: false
      });
      const expired = await seedUser(env.tenantId, "su-old", PERMISSIONS, {
        enrolled: true,
        steppedUp: true
      });

      await admin()`
        UPDATE awcms_sessions SET stepped_up_at = now() - interval '1 day'
        WHERE token_hash = ${hashSessionToken(expired.token)}
      `;

      const before = await snapshot();

      for (const { token } of [noStepUp, expired]) {
        for (const response of [
          await register("stepup-new", token),
          await disconnect(accountId, token),
          await remove(pending, token),
          await revoke(connectionId, token)
        ]) {
          expect(response.status).toBe(403);
          expect(
            (response.body as { error?: { code: string } }).error?.code
          ).toBe("STEP_UP_REQUIRED");
        }
      }

      expect(await snapshot()).toBe(before);
    });

    const patch = (
      id: string,
      token: string,
      body: Record<string, unknown>,
      key?: string
    ) =>
      call<Account>(patchAccount, {
        method: "PATCH",
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token,
        idempotencyKey: key,
        body
      });

    test("disabling and re-enabling need the step-up, a rename does not", async () => {
      if (!handlerReady) return;

      const live = (await register("stepup-live")).body.data!.id;
      const off = (await register("stepup-off")).body.data!.id;

      await admin()`
        UPDATE awcms_channel_accounts SET status = 'disabled' WHERE id = ${off}
      `;

      const stale = await seedUser(env.tenantId, "su-patch", PERMISSIONS, {
        enrolled: true,
        steppedUp: false
      });
      const before = await snapshot();

      for (const response of [
        await patch(live, stale.token, { status: "disabled" }),
        await patch(off, stale.token, { status: "pending" }),
        await patch(live, stale.token, {
          displayName: "Renamed",
          status: "disabled"
        })
      ]) {
        expect(response.status).toBe(403);
        expect(response.body.error?.code).toBe("STEP_UP_REQUIRED");
      }

      expect(await snapshot()).toBe(before);
      expect(
        (await patch(live, stale.token, { displayName: "Renamed" })).status
      ).toBe(200);

      const fresh = await seedUser(env.tenantId, "su-patch-ok", PERMISSIONS, {
        enrolled: true,
        steppedUp: true
      });
      const key = nextKey();

      expect(
        (await patch(live, fresh.token, { status: "disabled" }, key)).body.data!
          .status
      ).toBe("disabled");
      expect(
        (await patch(off, fresh.token, { status: "pending" })).body.data!.status
      ).toBe("pending");

      await admin()`
        UPDATE awcms_sessions SET stepped_up_at = now() - interval '1 day'
        WHERE token_hash = ${hashSessionToken(fresh.token)}
      `;

      const replay = await patch(
        live,
        fresh.token,
        { status: "disabled" },
        key
      );

      expect(replay.status).toBe(403);
      expect(replay.body.error?.code).toBe("STEP_UP_REQUIRED");
    });

    test("with a fresh step-up they succeed, and a replay after it expired is refused", async () => {
      if (!handlerReady) return;

      const pending = (await register("stepup-pending")).body.data!.id;
      const { connectionId, accountId } = await seedConnected();
      const fresh = await seedUser(env.tenantId, "su-fresh", PERMISSIONS, {
        enrolled: true,
        steppedUp: true
      });
      const key = nextKey();

      expect((await register("stepup-new", fresh.token)).status).toBe(201);
      expect((await disconnect(accountId, fresh.token, key)).status).toBe(200);
      expect((await remove(pending, fresh.token)).status).toBe(200);

      const other = await seedConnectedAgain(connectionId);

      expect((await revoke(other, fresh.token)).status).toBe(200);

      await admin()`
        UPDATE awcms_sessions SET stepped_up_at = now() - interval '1 day'
        WHERE token_hash = ${hashSessionToken(fresh.token)}
      `;

      const replay = await disconnect(accountId, fresh.token, key);

      expect(replay.status).toBe(403);
      expect((replay.body as { error?: { code: string } }).error?.code).toBe(
        "STEP_UP_REQUIRED"
      );
    });

    /** A second active connection: disconnecting its last account ended the first. */
    async function seedConnectedAgain(previous: string): Promise<string> {
      const rows = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${env.tenantId}, 'instagram', 'oauth2', 'active') RETURNING id
      `) as { id: string }[];

      expect(rows[0]!.id).not.toBe(previous);

      return rows[0]!.id;
    }

    test("a machine credential cannot register, disconnect or change a status, and nothing is written", async () => {
      if (!handlerReady) return;

      const id = (await register("stepup-machine")).body.data!.id;
      const person = await seedUser(env.tenantId, "su-machine", PERMISSIONS);
      const token = generateMachineCredentialToken(env.tenantId);

      await admin()`
        INSERT INTO awcms_machine_credentials
          (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
           allowed_write_actions, allowed_ip_cidrs, expires_at,
           created_by_tenant_user_id)
        VALUES (
          ${env.tenantId}, ${person.tenantUserId}, 'channel writer',
          ${hashMachineCredentialToken(token)},
          ${toPostgresTextArray(PERMISSIONS)}::text[],
          ${toPostgresTextArray(["create"])}::text[],
          ${toPostgresTextArray(["127.0.0.0/8", "::1/128"])}::text[],
          now() + interval '7 days', ${person.tenantUserId}
        )
      `;

      const { connectionId } = await seedConnected();
      const before = await snapshot();
      const code = (response: { body: unknown }) =>
        (response.body as { error?: { code: string } }).error?.code;

      // A `create` write reaches the handler, which names the reason.
      for (const response of [
        await register("stepup-by-machine", token),
        await patch(id, token, { status: "disabled" })
      ]) {
        expect(response.status).toBe(403);
        expect(code(response)).toBe("INTERACTIVE_SESSION_REQUIRED");
      }

      // `revoke` is not a machine write class: the guard refuses it first.
      for (const response of [
        await disconnect(id, token),
        await remove(id, token),
        await revoke(connectionId, token)
      ]) {
        expect(response.status).toBe(403);
        expect(code(response)).toBe("ACCESS_DENIED");
      }

      expect(await snapshot()).toBe(before);
    });
  });

  describe("capabilities and health", () => {
    test("absent means denied; an unsupported action is refused at write time; evidence is required to grant", async () => {
      if (!handlerReady) return;

      const id = (await register("cap-dev")).body.data!.id;
      const list = await call<{
        capabilities: {
          capability: string;
          state: string;
          effective: { allowed: boolean; code?: string };
        }[];
      }>(listCapabilities, {
        path: `${BASE}/accounts/${id}/capabilities`,
        params: { id }
      });

      expect(list.status).toBe(200);
      expect(list.body.data!.capabilities).toHaveLength(9);
      expect(
        list.body.data!.capabilities.every(
          (item) => item.state === "absent" && !item.effective.allowed
        )
      ).toBe(true);

      const put = (capability: string, body: unknown) =>
        call(putCapability, {
          method: "PUT",
          path: `${BASE}/accounts/${id}/capabilities/${capability}`,
          params: { id, capability },
          body
        });
      const evidence = {
        state: "granted",
        evidenceKind: "app_review_reference",
        evidenceRef: "review-1"
      };

      // StarSender cannot publish; inbound is unverified; broadcast is restricted.
      expect((await put("publish", evidence)).body.error?.code).toBe(
        "CAPABILITY_NOT_GRANTABLE"
      );
      expect((await put("inbound", evidence)).body.error?.code).toBe(
        "PROVIDER_UNVERIFIED"
      );
      expect((await put("broadcast", evidence)).body.error?.code).toBe(
        "PROVIDER_RESTRICTED"
      );
      expect((await put("reply", { state: "granted" })).status).toBe(400);
      expect((await put("teleport", evidence)).status).toBe(400);
      expect((await put("reply", evidence)).status).toBe(200);

      // Recorded, but a pending account still cannot use it.
      const after = await call<{
        capabilities: {
          capability: string;
          effective: { allowed: boolean; code?: string };
        }[];
      }>(listCapabilities, {
        path: `${BASE}/accounts/${id}/capabilities`,
        params: { id }
      });
      const reply = after.body.data!.capabilities.find(
        (item) => item.capability === "reply"
      )!;

      expect(reply.effective).toEqual({
        allowed: false,
        code: "ACCOUNT_NOT_USABLE"
      });
    });

    test("a TikTok account is given no conversation capability while no scope list was reviewed (#2334, #2358)", async () => {
      if (!handlerReady) return;

      const [connection] = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${env.tenantId}, 'tiktok', 'oauth2', 'active') RETURNING id
      `) as { id: string }[];
      const account = async (accountKind: string, externalId: string) => {
        const [row] = (await admin()`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, connection_id, access_mode)
          VALUES (${env.tenantId}, 'tiktok', ${accountKind}, ${externalId},
                  ${externalId}, 'oauth2', ${connection!.id}, 'tenant_wide')
          RETURNING id
        `) as { id: string }[];

        return row!.id;
      };
      const put = (id: string, evidenceKind: string) =>
        call(putCapability, {
          method: "PUT",
          path: `${BASE}/accounts/${id}/capabilities/dm`,
          params: { id, capability: "dm" },
          body: { state: "granted", evidenceKind, evidenceRef: "review-1" }
        });
      const business = await account("business_account", "tt-business");
      const creator = await account("creator_account", "tt-creator");

      expect((await put(business, "scope_list_hash")).body.error?.code).toBe(
        "PROVIDER_RESTRICTED"
      );
      // The matrix admits this cell with contract evidence. The connection does
      // not carry it: it was authorized for publishing.
      expect((await put(business, "contract_reference")).body.error?.code).toBe(
        "SCOPE_NOT_GRANTED"
      );
      expect((await put(creator, "contract_reference")).body.error?.code).toBe(
        "CAPABILITY_NOT_GRANTABLE"
      );

      const stored = await admin()`
        SELECT account_id, capability, state
        FROM awcms_channel_account_capabilities
        WHERE account_id IN (${business}, ${creator})
      `;

      expect([...stored]).toEqual([]);
    });

    test("health is read-only and null until a connector reports", async () => {
      if (!handlerReady) return;

      const id = (await register("health-dev")).body.data!.id;
      const response = await call<{
        status: string;
        health: unknown;
      }>(getHealth, {
        path: `${BASE}/accounts/${id}/health`,
        params: { id }
      });

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        status: "pending",
        health: null
      });
    });
  });

  describe("OAuth", () => {
    test("start is refused for a provider whose connector is not installed", async () => {
      if (!handlerReady) return;

      const response = await call(startOAuth, {
        method: "POST",
        path: `${BASE}/connections/oauth/start`,
        body: { provider: "facebook", scopes: ["pages_show_list"] }
      });

      expect(response.status).toBe(422);
      expect(response.body.error?.code).toBe("PROVIDER_ADAPTER_UNAVAILABLE");
    });

    test("start refuses a client-supplied redirect URI", async () => {
      if (!handlerReady) return;

      const response = await call(startOAuth, {
        method: "POST",
        path: `${BASE}/connections/oauth/start`,
        body: {
          provider: "facebook",
          scopes: [],
          redirectUri: "https://evil.example"
        }
      });

      expect(response.status).toBe(400);
    });

    test("the callback answers one STATE_INVALID for a missing, forged or foreign state", async () => {
      if (!handlerReady) return;

      for (const query of [
        "",
        "state=",
        `state=${env.tenantId}.${"A".repeat(43)}`,
        `state=${crypto.randomUUID()}.${"A".repeat(43)}&code=${CANARY}`
      ]) {
        const response = await call(oauthCallback, {
          path: `${BASE}/connections/oauth/callback`,
          query
        });

        expect(response.status).toBe(400);
        expect(response.body.error?.code).toBe("STATE_INVALID");
        expect(JSON.stringify(response.body)).not.toContain(CANARY);
      }

      expect(await everythingPersisted()).not.toContain(CANARY);
    });

    test("connections list is empty and never contains a credential field", async () => {
      if (!handlerReady) return;

      const response = await call<{
        items: unknown[];
        nextCursor: string | null;
      }>(listConnections, {
        path: `${BASE}/connections`
      });

      expect(response.status).toBe(200);
      expect(response.body.data).toEqual({ items: [], nextCursor: null });
    });
  });
  describe("Instagram Login authorisation through the real connector (Issue #1147)", () => {
    const APP_ID = "1234567890";
    const APP_URL = "https://cms.example.test";
    const CALLBACK = `${APP_URL}/api/v1/channel-accounts/connections/oauth/callback`;
    const SCOPES = [
      "instagram_business_basic",
      "instagram_business_content_publish"
    ];
    const IG_CODE = `CANARY-igcode-${randomBytes(8).toString("hex")}`;
    const savedApp: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const name of ["APP_URL", "APP_ENV"])
        savedApp[name] = process.env[name];

      process.env.APP_URL = APP_URL;
      process.env.APP_ENV = "test";
      clearChannelOAuthAdaptersForTests();
      registerChannelOAuthAdapter(createInstagramOAuthAdapter(APP_ID));
    });

    afterEach(() => {
      clearChannelOAuthAdaptersForTests();

      for (const [name, value] of Object.entries(savedApp)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const start = (
      body: unknown = { provider: "instagram", scopes: SCOPES },
      token?: string | null
    ) =>
      call<{ authorizationUrl: string; expiresAt: string }>(startOAuth, {
        method: "POST",
        path: `${BASE}/connections/oauth/start`,
        token,
        body
      });

    const stateOf = (authorizationUrl: string) =>
      new URL(authorizationUrl).searchParams.get("state")!;

    const finish = (query: string, token?: string | null) =>
      call<{ connectionId: string; grantState: string }>(oauthCallback, {
        path: `${BASE}/connections/oauth/callback`,
        query,
        token
      });

    const counts = async () =>
      (
        (await admin()`
          SELECT (SELECT count(*)::int FROM awcms_channel_oauth_states) AS states,
                 (SELECT count(*)::int FROM awcms_channel_secrets) AS secrets,
                 (SELECT count(*)::int FROM awcms_channel_provider_connections) AS connections
        `) as { states: number; secrets: number; connections: number }[]
      )[0]!;

    test("start answers Instagram's authorisation window with this deployment's exact callback, the two publishing scopes, our state and no PKCE", async () => {
      if (!handlerReady) return;

      const response = await start();

      expect(response.status).toBe(200);
      expect(Object.keys(response.body.data!).sort()).toEqual([
        "authorizationUrl",
        "expiresAt"
      ]);

      const url = new URL(response.body.data!.authorizationUrl);

      expect(`${url.origin}${url.pathname}`).toBe(
        "https://www.instagram.com/oauth/authorize"
      );
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: APP_ID,
        redirect_uri: CALLBACK,
        response_type: "code",
        scope: SCOPES.join(","),
        state: expect.stringMatching(
          new RegExp(`^${env.tenantId}\\.[A-Za-z0-9_-]{43}$`)
        )
      });
      expect(url.searchParams.has("code_challenge")).toBe(false);

      // Only a hash of the state is stored, and no PKCE verifier exists.
      const rows = (await admin()`
        SELECT state_hash, pkce_secret_id, requested_scopes,
               round(extract(epoch FROM expires_at - created_at))::int AS ttl_seconds
        FROM awcms_channel_oauth_states
      `) as {
        state_hash: string;
        pkce_secret_id: string | null;
        requested_scopes: string[];
        ttl_seconds: number;
      }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.pkce_secret_id).toBeNull();
      expect(rows[0]!.requested_scopes).toEqual(SCOPES);
      expect(rows[0]!.ttl_seconds).toBe(600);
      expect((await counts()).secrets).toBe(0);

      const raw = stateOf(response.body.data!.authorizationUrl).split(".")[1]!;

      expect(await everythingPersisted()).not.toContain(raw);

      const audit = (await admin()`
        SELECT severity, attributes FROM awcms_audit_events
        WHERE action = 'channel_accounts.oauth.start'
      `) as { severity: string; attributes: Record<string, unknown> }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.attributes).toEqual({
        provider: "instagram",
        purpose: "publishing",
        scopeCount: 2
      });
    });

    test("a scope outside the publishing pair, or a missing one, is refused and writes nothing", async () => {
      if (!handlerReady) return;

      for (const scopes of [
        ["instagram_business_basic"],
        ["instagram_business_content_publish"],
        [],
        [...SCOPES, "instagram_business_manage_messages"],
        [...SCOPES, "instagram_business_manage_comments"],
        ["pages_show_list", ...SCOPES]
      ]) {
        const response = await start({ provider: "instagram", scopes });

        expect(response.status, scopes.join(",")).toBe(422);
        expect(response.body.error?.code).toBe("SCOPES_NOT_PERMITTED");
      }

      expect(await counts()).toEqual({ states: 0, secrets: 0, connections: 0 });
    });

    test("without the connector, or without a declared APP_URL, start stays PROVIDER_ADAPTER_UNAVAILABLE", async () => {
      if (!handlerReady) return;

      clearChannelOAuthAdaptersForTests();

      const noAdapter = await start();

      expect(noAdapter.status).toBe(422);
      expect(noAdapter.body.error?.code).toBe("PROVIDER_ADAPTER_UNAVAILABLE");

      registerChannelOAuthAdapter(createInstagramOAuthAdapter(APP_ID));
      delete process.env.APP_URL;

      const noOrigin = await start();

      expect(noOrigin.status).toBe(422);
      expect(noOrigin.body.error?.code).toBe("PROVIDER_ADAPTER_UNAVAILABLE");
      expect(await counts()).toEqual({ states: 0, secrets: 0, connections: 0 });
    });

    test("start is default-deny: no session is 401, no role or a read-only role is 403, and nothing is written", async () => {
      if (!handlerReady) return;

      const noRole = await seedUser(env.tenantId, "ig-norole", []);
      const reader = await seedUser(env.tenantId, "ig-reader", [
        "channel_accounts.accounts.read"
      ]);

      expect((await start(undefined, null)).status).toBe(401);
      expect((await start(undefined, noRole.token)).status).toBe(403);
      expect((await start(undefined, reader.token)).status).toBe(403);
      expect(await counts()).toEqual({ states: 0, secrets: 0, connections: 0 });
    });

    test("the callback hands off a pending connection holding the code only as ciphertext, and echoes neither the code nor the state", async () => {
      if (!handlerReady) return;

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const response = await finish(
        `state=${encodeURIComponent(state)}&code=${IG_CODE}`
      );

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        grantState: "pending",
        awaitingExchange: true
      });
      expect(JSON.stringify(response.body)).not.toContain(IG_CODE);
      expect(JSON.stringify(response.body)).not.toContain(state.split(".")[1]!);

      const rows = (await admin()`
        SELECT provider, auth_mode, grant_state, pending_code_secret_id,
               access_secret_id
        FROM awcms_channel_provider_connections
      `) as {
        provider: string;
        grant_state: string;
        pending_code_secret_id: string | null;
        access_secret_id: string | null;
      }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "instagram",
        grant_state: "pending",
        access_secret_id: null
      });
      expect(rows[0]!.pending_code_secret_id).not.toBeNull();

      // The code is in no row in plaintext: the secret store holds ciphertext.
      const persisted = await everythingPersisted();

      expect(persisted).not.toContain(IG_CODE);
      expect(persisted).not.toContain(state.split(".")[1]!);
    });

    test("a replayed state is STATE_INVALID and leaves a warning trace without the state or the code", async () => {
      if (!handlerReady) return;

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const query = `state=${encodeURIComponent(state)}&code=${IG_CODE}`;

      expect((await finish(query)).status).toBe(200);

      const replay = await finish(query);

      expect(replay.status).toBe(400);
      expect(replay.body.error?.code).toBe("STATE_INVALID");
      expect((await counts()).connections).toBe(1);

      const audit = (await admin()`
        SELECT severity, attributes, message FROM awcms_audit_events
        WHERE action = 'channel_accounts.oauth.callback_refused'
      `) as { severity: string; attributes: unknown }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.severity).toBe("warning");
      expect(JSON.stringify(audit)).not.toContain(IG_CODE);
      expect(JSON.stringify(audit)).not.toContain(state.split(".")[1]!);
    });

    test("another person of the same tenant cannot complete my authorisation, and I still can", async () => {
      if (!handlerReady) return;

      const other = await seedUser(env.tenantId, "ig-other", [
        "channel_accounts.accounts.create"
      ]);
      const state = stateOf((await start()).body.data!.authorizationUrl);
      const query = `state=${encodeURIComponent(state)}&code=${IG_CODE}`;
      const hijack = await finish(query, other.token);

      expect(hijack.status).toBe(400);
      expect(hijack.body.error?.code).toBe("STATE_INVALID");
      expect((await counts()).connections).toBe(0);

      expect((await finish(query)).status).toBe(200);
    });

    test("another session of the SAME person cannot complete my authorization, and mine still can (#2358)", async () => {
      if (!handlerReady) return;

      const secondDevice = generateSessionToken();

      await admin()`
        INSERT INTO awcms_sessions
          (tenant_id, identity_id, token_hash, expires_at, assurance_level,
           last_authenticated_at)
        SELECT tenant_id, identity_id, ${hashSessionToken(secondDevice)},
               now() + interval '8 hours', 'aal1', now()
        FROM awcms_tenant_users WHERE id = ${env.ownerTenantUserId}
      `;

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const query = `state=${encodeURIComponent(state)}&code=${IG_CODE}`;
      const other = await finish(query, secondDevice);

      expect(other.status).toBe(400);
      expect(other.body.error?.code).toBe("STATE_INVALID");
      expect((await counts()).connections).toBe(0);
      expect((await finish(query)).status).toBe(200);
    });

    test("a state that names another tenant, a forged token and an expired state are all the same STATE_INVALID", async () => {
      if (!handlerReady) return;

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const [, token] = state.split(".");
      const foreign = `${crypto.randomUUID()}.${token}`;
      const forged = `${env.tenantId}.${"A".repeat(43)}`;

      for (const candidate of [foreign, forged]) {
        const response = await finish(
          `state=${encodeURIComponent(candidate)}&code=${IG_CODE}`
        );

        expect(response.status).toBe(400);
        expect(response.body.error?.code).toBe("STATE_INVALID");
      }

      // Expired: ten minutes and a second later by the database clock.
      await admin()`
        UPDATE awcms_channel_oauth_states
        SET expires_at = now() - interval '1 second'
      `;

      const expired = await finish(
        `state=${encodeURIComponent(state)}&code=${IG_CODE}`
      );

      expect(expired.status).toBe(400);
      expect(expired.body.error?.code).toBe("STATE_INVALID");
      expect((await counts()).connections).toBe(0);
    });

    test("a browser page load is redirected to the screen with one result code; a fetch keeps the JSON", async () => {
      if (!handlerReady) return;

      const load = (query: string, token = env.token) =>
        invoke(oauthCallback, {
          path: `${BASE}/connections/oauth/callback?${query}`,
          headers: {
            "x-awcms-tenant-id": env.tenantId,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document"
          },
          locals: { correlationId: "corr-api-1154" }
        });
      const expectRedirect = (
        answer: Awaited<ReturnType<typeof load>>,
        result: string
      ) => {
        expect(answer.status).toBe(303);
        expect(answer.response.headers.get("location")).toBe(
          `/admin/channel-accounts?connect=${result}`
        );
        expect(answer.response.headers.get("cache-control")).toBe("no-store");
        expect(answer.response.headers.get("referrer-policy")).toBe(
          "no-referrer"
        );
        expect(answer.body).toBeUndefined();
      };

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const query = `state=${encodeURIComponent(state)}&code=${IG_CODE}`;

      expectRedirect(await load(query), "pending");
      expect((await counts()).connections).toBe(1);
      expectRedirect(await load(query), "invalid");
      expectRedirect(await load("code=x"), "invalid");
      expectRedirect(await load(query, ""), "unavailable");

      const second = stateOf((await start()).body.data!.authorizationUrl);

      expectRedirect(
        await load(`state=${encodeURIComponent(second)}&error=access_denied`),
        "denied"
      );

      // The replay was refused and still left its audit row.
      const audit = (await admin()`
        SELECT action FROM awcms_audit_events
        WHERE action IN ('channel_accounts.oauth.callback_refused',
                         'channel_accounts.oauth.denied')
        ORDER BY action
      `) as { action: string }[];

      expect(audit.map((row) => row.action)).toEqual([
        "channel_accounts.oauth.callback_refused",
        "channel_accounts.oauth.denied"
      ]);

      const fetched = await finish(query);

      expect(fetched.status).toBe(400);
      expect(fetched.body.error?.code).toBe("STATE_INVALID");
    });

    /** An active publishing authorization naming `subject`, started by the owner. */
    const activeConnection = async (subject: string | null) => {
      const state = stateOf((await start()).body.data!.authorizationUrl);
      const done = await finish(
        `state=${encodeURIComponent(state)}&code=${IG_CODE}`
      );
      const id = done.body.data!.connectionId;

      await admin()`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'active', external_subject_id = ${subject}
        WHERE id = ${id}
      `;

      return id;
    };
    const register = (connectionId: string, externalId?: string) =>
      call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body: {
          provider: "instagram",
          accountKind: Object.keys(PROVIDER_MATRIX.instagram!.kinds)[0]!,
          authMode: "oauth2",
          displayName: "Shop",
          connectionId,
          ...(externalId ? { externalId } : {})
        }
      });

    test("registration without externalId takes the connection's subject; a different one is refused", async () => {
      if (!handlerReady) return;

      const connectionId = await activeConnection("17840000000000001");
      const mismatch = await register(connectionId, "17840000000000002");

      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error?.code).toBe("CONNECTION_NOT_FOUND");

      const created = await register(connectionId);

      expect(created.status).toBe(201);
      expect(created.body.data).toMatchObject({
        externalId: "17840000000000001",
        status: "connected"
      });
    });

    test("without a subject externalId stays required", async () => {
      if (!handlerReady) return;

      const connectionId = await activeConnection(null);
      const refused = await register(connectionId);

      expect(refused.status).toBe(400);
      expect(refused.body.error?.code).toBe("VALIDATION_ERROR");
      expect((await register(connectionId, "17840000000000003")).status).toBe(
        201
      );
    });

    test("another tenant's connection supplies no identity", async () => {
      if (!handlerReady) return;

      const other = (await admin()`
        INSERT INTO awcms_tenants (tenant_code, tenant_name)
        VALUES ('ca-other', 'Other')
        RETURNING id
      `) as { id: string }[];
      const foreign = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state, external_subject_id)
        VALUES (${other[0]!.id}, 'instagram', 'oauth2', 'active',
                '17840000000000004')
        RETURNING id
      `) as { id: string }[];
      const connectionId = foreign[0]!.id;

      const refused = await register(connectionId);

      expect(refused.status).toBe(422);
      expect(refused.body.error?.code).toBe("CONNECTION_NOT_FOUND");
      expect(JSON.stringify(refused.body)).not.toContain("17840000000000004");
    });

    test("an ended account is moved to a new authorization of the same identity", async () => {
      if (!handlerReady) return;

      const first = await activeConnection("17840000000000005");
      const account = (await register(first)).body.data!;

      await admin()`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'expired' WHERE id = ${first}
      `;

      const second = await activeConnection("17840000000000005");
      // What the screen's "Use for" button calls.
      const moved = await call<Account>(putAccountConnection, {
        method: "PUT",
        path: `${BASE}/accounts/${account.id}/connection`,
        params: { id: account.id },
        body: { connectionId: second }
      });

      expect(moved.status).toBe(200);
      expect(moved.body.data).toMatchObject({
        connectionId: second,
        status: "connected"
      });
    });

    test("a denial by the person is AUTHORIZATION_DENIED, consumes the state, creates nothing and does not echo Instagram's text", async () => {
      if (!handlerReady) return;

      const state = stateOf((await start()).body.data!.authorizationUrl);
      const denied = await finish(
        `state=${encodeURIComponent(state)}&error=access_denied&error_reason=user_denied&error_description=${encodeURIComponent("The user denied your request")}`
      );

      expect(denied.status).toBe(403);
      expect(denied.body.error?.code).toBe("AUTHORIZATION_DENIED");
      expect(JSON.stringify(denied.body)).not.toContain("user denied");
      expect(await counts()).toEqual({ states: 1, secrets: 0, connections: 0 });

      // The state is spent: a late code under it is refused.
      const late = await finish(
        `state=${encodeURIComponent(state)}&code=${IG_CODE}`
      );

      expect(late.status).toBe(400);
      expect(late.body.error?.code).toBe("STATE_INVALID");
    });
  });
  describe("PUT accounts/{id}/connection (#2358)", () => {
    const PAGE = "100000358";
    const HASH = `sha256:${"0".repeat(64)}`;

    type Bound = {
      id: string;
      status: string;
      connectionId: string;
    };

    async function seedGrant(
      options: {
        provider?: string;
        subject?: string | null;
        purpose?: "publishing" | "conversation";
        grantState?: string;
        connectedBy?: string;
        scopes?: string[];
      } = {}
    ): Promise<string> {
      const [secret] = (await admin()`
        INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
        VALUES (${env.tenantId}, 'provider_access_token', 'v2:k1:AA:AA:AA', 'k1')
        RETURNING id
      `) as { id: string }[];
      const [row] = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state, access_secret_id,
           external_subject_id, connected_by, purpose, granted_scopes,
           scope_list_hash)
        VALUES (${env.tenantId}, ${options.provider ?? "facebook"}, 'oauth2',
                ${options.grantState ?? "active"},
                ${options.grantState === "revoked" ? null : secret!.id},
                ${options.subject === undefined ? PAGE : options.subject},
                ${options.connectedBy ?? env.ownerTenantUserId},
                ${options.purpose ?? "publishing"}, ${options.scopes ?? []},
                ${HASH})
        RETURNING id
      `) as { id: string }[];

      return row!.id;
    }

    async function seedPage(
      connectionId: string,
      status: string,
      capabilities: string[] = [],
      claimBasis: "registration" | "verification" = "registration"
    ): Promise<string> {
      const [row] = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, status, access_mode, revoked_at,
           claim_basis)
        VALUES (${env.tenantId}, 'facebook', 'page', ${PAGE}, 'Page', 'oauth2',
                ${connectionId}, ${status}, 'tenant_wide',
                ${status === "revoked" ? new Date() : null}, ${claimBasis})
        RETURNING id
      `) as { id: string }[];

      for (const capability of capabilities) {
        await admin()`
          INSERT INTO awcms_channel_account_capabilities
            (tenant_id, account_id, capability, state, evidence_kind,
             evidence_ref, matrix_version, verified_at)
          VALUES (${env.tenantId}, ${row!.id}, ${capability}, 'granted',
                  'app_review_reference', 'fixture-review', 1, now())
        `;
      }

      return row!.id;
    }

    const bind = (
      id: string,
      connectionId: unknown,
      options: { token?: string; key?: string | null; extra?: object } = {}
    ) =>
      call<Bound & { previousConnectionRevoked: boolean }>(
        putAccountConnection,
        {
          method: "PUT",
          path: `${BASE}/accounts/${id}/connection`,
          params: { id },
          token: options.token,
          idempotencyKey: options.key,
          body: { connectionId, ...options.extra }
        }
      );
    const rowOf = async (id: string) =>
      (
        (await admin()`
          SELECT status, status_reason, connection_id, revoked_at
          FROM awcms_channel_accounts WHERE id = ${id}
        `) as {
          status: string;
          status_reason: string | null;
          connection_id: string;
          revoked_at: Date | null;
        }[]
      )[0]!;
    const grantOf = async (id: string) =>
      (
        (await admin()`
          SELECT grant_state, access_secret_id
          FROM awcms_channel_provider_connections WHERE id = ${id}
        `) as { grant_state: string; access_secret_id: string | null }[]
      )[0]!;

    test("a new authorization takes over the account, ends the old one with its token, and keeps the capabilities", async () => {
      if (!handlerReady) return;

      const old = await seedGrant({ grantState: "expired" });
      const page = await seedPage(old, "degraded", ["publish"]);
      const renewed = await seedGrant();
      const key = nextKey();
      const response = await bind(page, renewed, { key });

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        id: page,
        status: "connected",
        connectionId: renewed,
        previousConnectionRevoked: true
      });
      expect(await rowOf(page)).toMatchObject({
        status: "connected",
        status_reason: null,
        connection_id: renewed
      });
      expect(await grantOf(old)).toEqual({
        grant_state: "revoked",
        access_secret_id: null
      });
      expect((await grantOf(renewed)).grant_state).toBe("active");
      expect([
        ...(await admin()`
          SELECT capability, state FROM awcms_channel_account_capabilities
        `)
      ]).toEqual([{ capability: "publish", state: "granted" }]);

      const replay = await bind(page, renewed, { key });

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(response.body);

      const audit = (await admin()`
        SELECT severity, attributes FROM awcms_audit_events
        WHERE action = 'channel_accounts.account.connection_set'
      `) as { severity: string; attributes: Record<string, unknown> }[];

      expect(audit).toEqual([
        {
          severity: "warning",
          attributes: {
            provider: "facebook",
            purpose: "publishing",
            connectionId: renewed,
            previousConnectionId: old,
            previousConnectionRevoked: true,
            capabilitiesWithdrawn: 0
          }
        }
      ]);
      expect(JSON.stringify([response.body, audit])).not.toContain("v2:k1");
    });

    test("an account left `pending` before the upgrade is connected by the person who names its own connection again", async () => {
      if (!handlerReady) return;

      const grant = await seedGrant();
      const page = await seedPage(grant, "pending");
      const response = await bind(page, grant);

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        status: "connected",
        previousConnectionRevoked: false
      });
      expect((await grantOf(grant)).grant_state).toBe("active");
    });

    test("a revoked account comes back without the permissions it had", async () => {
      if (!handlerReady) return;

      const old = await seedGrant();
      const page = await seedPage(old, "connected", ["publish"]);

      expect(
        (
          await call(disconnectAccount, {
            method: "POST",
            path: `${BASE}/accounts/${page}/disconnect`,
            params: { id: page }
          })
        ).status
      ).toBe(200);

      const response = await bind(page, await seedGrant());

      expect(response.status).toBe(200);
      expect(await rowOf(page)).toMatchObject({
        status: "connected",
        revoked_at: null
      });
      expect([
        ...(await admin()`
          SELECT capability, state, evidence_kind, evidence_ref
          FROM awcms_channel_account_capabilities
        `)
      ]).toEqual([
        {
          capability: "publish",
          state: "denied",
          evidence_kind: null,
          evidence_ref: null
        }
      ]);
    });

    test("a connection that still serves another account is not ended", async () => {
      if (!handlerReady) return;

      const shared = await seedGrant({ subject: null });
      const page = await seedPage(shared, "connected");

      await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, status, access_mode)
        VALUES (${env.tenantId}, 'facebook', 'page', '100000999', 'Other',
                'oauth2', ${shared}, 'connected', 'tenant_wide')
      `;

      const response = await bind(page, await seedGrant());

      expect(response.body.data).toMatchObject({
        previousConnectionRevoked: false
      });
      expect((await grantOf(shared)).grant_state).toBe("active");
    });

    test("another subject, purpose, provider or state is refused and changes nothing", async () => {
      if (!handlerReady) return;

      const old = await seedGrant({ grantState: "expired" });
      const page = await seedPage(old, "degraded");
      const before = await rowOf(page);

      for (const [options, code] of [
        [{ subject: "100000999" }, "CONNECTION_MISMATCH"],
        [{ subject: null }, "CONNECTION_MISMATCH"],
        [{ purpose: "conversation" }, "CONNECTION_PURPOSE_MISMATCH"],
        [{ provider: "instagram" }, "CONNECTION_MISMATCH"],
        [{ grantState: "expired" }, "CONNECTION_NOT_ACTIVE"],
        [{ grantState: "revoked" }, "CONNECTION_NOT_ACTIVE"]
      ] as [Parameters<typeof seedGrant>[0], string][]) {
        const response = await bind(page, await seedGrant(options));

        expect(response.status, JSON.stringify(options)).toBe(422);
        expect(response.body.error?.code, JSON.stringify(options)).toBe(code);
      }

      const unknown = await bind(page, crypto.randomUUID());

      expect(unknown.status).toBe(422);
      expect(unknown.body.error?.code).toBe("CONNECTION_NOT_FOUND");
      expect(await rowOf(page)).toEqual(before);
      expect((await grantOf(old)).grant_state).toBe("expired");
    });

    test("an id another tenant holds is the 409 of a registration, and nothing of the account is touched", async () => {
      if (!handlerReady) return;

      const other = crypto.randomUUID();

      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${other}, 'bind-holder', 'Holder')
      `;
      await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, access_mode, claim_basis)
        VALUES (${other}, 'facebook', 'page', ${PAGE}, 'Held', 'oauth2',
                'connected', 'tenant_wide', 'verification')
      `;

      for (const status of ["pending", "revoked"]) {
        const old = await seedGrant();
        const page = await seedPage(old, status, ["publish"], "verification");
        const before = await rowOf(page);
        const response = await bind(page, await seedGrant());

        expect(response.status, status).toBe(409);
        expect(response.body.error?.code, status).toBe(
          "ACCOUNT_ALREADY_REGISTERED"
        );
        expect(await rowOf(page), status).toEqual(before);
        expect(await grantOf(old), status).toMatchObject({
          grant_state: "active",
          access_secret_id: expect.any(String)
        });
        expect(
          [
            ...(await admin()`
              SELECT state FROM awcms_channel_account_capabilities
              WHERE account_id = ${page}
            `)
          ],
          status
        ).toEqual([{ state: "granted" }]);
        expect(
          [
            ...(await admin()`
              SELECT 1 FROM awcms_channel_account_health
              WHERE account_id = ${page}
            `)
          ],
          status
        ).toEqual([]);
        await admin()`
          UPDATE awcms_channel_accounts
          SET deleted_at = now(), status = 'deleted'
          WHERE id = ${page}
        `;
      }

      expect([
        ...(await admin()`
            SELECT 1 FROM awcms_audit_events
            WHERE action = 'channel_accounts.account.connection_set'
          `)
      ]).toEqual([]);
    });

    test("naming the current connection again leaves a degraded account degraded", async () => {
      if (!handlerReady) return;

      const grant = await seedGrant();
      const page = await seedPage(grant, "degraded");
      const before = await rowOf(page);
      const response = await bind(page, grant);

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        status: "degraded",
        previousConnectionRevoked: false
      });
      expect(await rowOf(page)).toEqual(before);
      expect([
        ...(await admin()`
          SELECT 1 FROM awcms_channel_account_health WHERE account_id = ${page}
        `)
      ]).toEqual([]);
    });

    test("an account whose connection changed after the caller was authorized is refused", async () => {
      if (!handlerReady) return;

      const checked = await seedGrant();
      const current = await seedGrant();
      const next = await seedGrant();
      const page = await seedPage(current, "connected");
      const before = await rowOf(page);
      const outcome = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        env.tenantId,
        (tx) =>
          setAccountConnection(
            tx,
            defaultSecretStore,
            env.tenantId,
            env.ownerTenantUserId,
            page,
            next,
            checked
          )
      );

      expect(outcome).toEqual({
        outcome: "refused",
        code: "ACCOUNT_CONNECTION_CHANGED"
      });
      expect(await rowOf(page)).toEqual(before);
      expect((await grantOf(current)).grant_state).toBe("active");
    });

    test("a disabled account and one without OAuth are refused", async () => {
      if (!handlerReady) return;

      const page = await seedPage(await seedGrant(), "disabled");
      const disabled = await bind(page, await seedGrant());

      expect(disabled.status).toBe(409);
      expect(disabled.body.error?.code).toBe("ACCOUNT_STATE_INVALID");

      const device = (await register("bind-dev")).body.data!.id;
      const noOAuth = await bind(device, await seedGrant());

      expect(noOAuth.status).toBe(422);
      expect(noOAuth.body.error?.code).toBe("AUTH_MODE_INVALID");
    });

    test("the body is one UUID, and the Idempotency-Key is required", async () => {
      if (!handlerReady) return;

      const page = await seedPage(await seedGrant(), "pending");

      for (const value of [null, "", "x", 1, [], undefined]) {
        expect((await bind(page, value)).status, String(value)).toBe(400);
      }

      expect(
        (
          await bind(page, crypto.randomUUID(), {
            extra: { status: "connected" }
          })
        ).status
      ).toBe(400);
      expect(
        (await bind(page, crypto.randomUUID(), { key: null })).body.error?.code
      ).toBe("IDEMPOTENCY_REQUIRED");
    });

    test("it needs the connect permission, ownership, authority over the new connection, the right to end the old one, and a fresh step-up", async () => {
      if (!handlerReady) return;

      const connect = "channel_accounts.accounts.create";
      const end = "channel_accounts.accounts.revoke";
      const old = await seedGrant();
      const page = await seedPage(old, "connected");
      const reader = await seedUser(env.tenantId, "bind-reader", [
        "channel_accounts.accounts.read"
      ]);
      const connector = await seedUser(env.tenantId, "bind-connect", [connect]);
      const operator = await seedUser(env.tenantId, "bind-op", [connect, end]);
      const enrolled = await seedUser(
        env.tenantId,
        "bind-mfa",
        [connect, end],
        { enrolled: true }
      );

      expect(
        (await bind(page, await seedGrant(), { token: reader.token })).status
      ).toBe(403);

      const theirs = (user: { tenantUserId: string }) =>
        seedGrant({ connectedBy: user.tenantUserId });
      const cannotEnd = await bind(page, await theirs(connector), {
        token: connector.token
      });

      expect(cannotEnd.status).toBe(403);
      expect(cannotEnd.body.error?.code).toBe("ACCESS_DENIED");

      const steppedDown = await bind(page, await theirs(enrolled), {
        token: enrolled.token
      });

      expect(steppedDown.status).toBe(403);
      expect(steppedDown.body.error?.code).toBe("STEP_UP_REQUIRED");

      // An assigned account the caller does not own is the uniform 404.
      await admin()`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind)
        VALUES (${env.tenantId}, ${page}, ${env.ownerTenantUserId}, 'owner'),
               (${env.tenantId}, ${page}, ${operator.tenantUserId}, 'operator')
      `;
      await admin()`
        UPDATE awcms_channel_accounts SET access_mode = 'assigned'
        WHERE id = ${page}
      `;
      expect(
        (await bind(page, await theirs(operator), { token: operator.token }))
          .status
      ).toBe(404);

      await admin()`
        UPDATE awcms_channel_account_assignments SET kind = 'owner'
        WHERE account_id = ${page}
      `;

      // Somebody else's connection answers like one that does not exist.
      const borrowed = await seedGrant();

      await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, status)
        VALUES (${env.tenantId}, 'facebook', 'page', '100000777', 'Theirs',
                'oauth2', ${borrowed}, 'connected')
      `;

      const foreign = await bind(page, borrowed, { token: operator.token });

      expect(foreign.status).toBe(422);
      expect(foreign.body.error?.code).toBe("CONNECTION_NOT_FOUND");
      expect((await rowOf(page)).connection_id).toBe(old);

      expect(
        (await bind(page, await theirs(operator), { token: operator.token }))
          .status
      ).toBe(200);
    });
  });
  describe("business scope and connection authority (ADR-0148 review M1, M2, M3)", () => {
    const OPERATOR_KEYS = [
      "channel_accounts.accounts.read",
      "channel_accounts.accounts.create",
      "channel_accounts.accounts.revoke"
    ];

    async function seedOffice(code: string): Promise<string> {
      const rows = (await admin()`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${env.tenantId}, ${code}, ${`Office ${code}`})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }

    /** Confines a person to an office, as an active business-scope assignment. */
    async function holdScope(tenantUserId: string, officeId: string) {
      await admin()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id)
        VALUES (${env.tenantId}, ${tenantUserId}, 'office', ${officeId},
                ${env.ownerTenantUserId})
      `;
    }

    async function seedConnection(
      options: {
        state?: string;
        officeId?: string;
        connectedBy?: string;
      } = {}
    ): Promise<string> {
      const rows = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state, connected_by,
           business_scope_type, business_scope_id)
        VALUES (${env.tenantId}, 'facebook', 'oauth2',
                ${options.state ?? "failed"}, ${options.connectedBy ?? null},
                ${options.officeId ? "office" : null},
                ${options.officeId ?? null})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }

    async function seedBoundAccount(
      connectionId: string,
      externalId: string,
      scope: { officeId: string } | null = null,
      // #1215 M-c: `assigned` is the default (nobody but the assignees and the
      // administrator sees it); a test of SCOPE or LISTING behaviour, not of
      // assignment, passes `tenant_wide` so that only the scope decides.
      accessMode: "assigned" | "tenant_wide" = "assigned"
    ): Promise<string> {
      const rows = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, connection_id, business_scope_type, business_scope_id,
           access_mode)
        VALUES (${env.tenantId}, 'facebook', 'page', ${externalId},
                ${`Page ${externalId}`}, 'oauth2', ${connectionId},
                ${scope ? "office" : null}, ${scope?.officeId ?? null},
                ${accessMode})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }

    function assign(accountId: string, tenantUserId: string, kind: string) {
      return call(postAssignment, {
        method: "POST",
        path: `${BASE}/accounts/${accountId}/assignments`,
        params: { id: accountId },
        body: { tenantUserId, kind }
      });
    }

    function revoke(connectionId: string, token: string) {
      return call<{ accountsRevoked: number }>(revokeConnection, {
        method: "POST",
        path: `${BASE}/connections/${connectionId}/revoke`,
        params: { id: connectionId },
        token
      });
    }

    const grantState = async (connectionId: string) =>
      (
        (await admin()`
          SELECT grant_state FROM awcms_channel_provider_connections
          WHERE id = ${connectionId}
        `) as { grant_state: string }[]
      )[0]!.grant_state;

    test("revoking a connection needs owner authority over EVERY account it holds, else the uniform 404", async () => {
      if (!handlerReady) return;

      const operator = await seedUser(env.tenantId, "op", OPERATOR_KEYS);
      const connection = await seedConnection();
      const mine = await seedBoundAccount(connection, "10000021");
      const theirs = await seedBoundAccount(connection, "10000022");

      expect((await assign(mine, operator.tenantUserId, "owner")).status).toBe(
        200
      );
      expect(
        (await assign(theirs, env.ownerTenantUserId, "owner")).status
      ).toBe(200);

      const unknown = await revoke(crypto.randomUUID(), operator.token);
      const refused = await revoke(connection, operator.token);

      expect(refused.status).toBe(404);
      expect(refused.body).toEqual(unknown.body);
      expect(await grantState(connection)).toBe("failed");

      // Operator on the second account is not enough: revoking needs `owner`.
      expect(
        (await assign(theirs, operator.tenantUserId, "operator")).status
      ).toBe(200);
      expect((await revoke(connection, operator.token)).status).toBe(404);
      expect(await grantState(connection)).toBe("failed");

      expect(
        (await assign(theirs, operator.tenantUserId, "owner")).status
      ).toBe(200);

      const done = await revoke(connection, operator.token);

      expect(done.status).toBe(200);
      expect(done.body.data!.accountsRevoked).toBe(2);
      expect(await grantState(connection)).toBe("revoked");
    });

    test("Issue #1160 audit M2: a child account is registered under a parent only when the caller may operate the parent AND the child's scope is contained in the parent's; every refusal is the same 422 PARENT_INVALID", async () => {
      if (!handlerReady) return;

      const officeA = await seedOffice("m2-a");
      const officeB = await seedOffice("m2-b");
      const parentRows = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, business_scope_type, business_scope_id)
        VALUES (${env.tenantId}, 'mailketing', 'esp_account', 'm2-esp-a',
                'Brand A account', 'api_token', 'office', ${officeA})
        RETURNING id
      `) as { id: string }[];
      const parentId = parentRows[0]!.id;
      // Holds BOTH offices, and may operate the parent.
      const operator = await seedUser(env.tenantId, "m2-op", OPERATOR_KEYS);
      // Holds office A, but is not assigned to the parent.
      const stranger = await seedUser(env.tenantId, "m2-x", OPERATOR_KEYS);

      await holdScope(operator.tenantUserId, officeA);
      await holdScope(operator.tenantUserId, officeB);
      await holdScope(stranger.tenantUserId, officeA);
      // Seeded directly: the owner does not hold office A, so the assignment
      // route would (rightly) not show it the scoped parent.
      await admin()`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind)
        VALUES (${env.tenantId}, ${parentId}, ${operator.tenantUserId}, 'operator')
      `;

      const register = (
        externalId: string,
        parentAccountId: string,
        officeId: string,
        token: string
      ) =>
        call<Account>(createAccount, {
          method: "POST",
          path: `${BASE}/accounts`,
          token,
          body: {
            provider: "mailketing",
            accountKind: "sender_identity",
            externalId,
            displayName: externalId,
            authMode: "api_token",
            parentAccountId,
            businessScope: { type: "office", id: officeId }
          }
        });

      // Brand B's sender under brand A's account: the caller holds both
      // scopes and may operate the parent; containment alone refuses it.
      const crossScope = await register(
        "m2-b@brand.example",
        parentId,
        officeB,
        operator.token
      );
      const unknown = await register(
        "m2-u@brand.example",
        crypto.randomUUID(),
        officeA,
        operator.token
      );
      // The right scope, but a parent this person may not operate.
      const notMine = await register(
        "m2-n@brand.example",
        parentId,
        officeA,
        stranger.token
      );

      for (const refused of [crossScope, unknown, notMine]) {
        expect(refused.status).toBe(422);
        expect(refused.body.error?.code).toBe("PARENT_INVALID");
        expect(refused.body).toEqual(unknown.body);
      }

      const contained = await register(
        "m2-a@brand.example",
        parentId,
        officeA,
        operator.token
      );

      expect(contained.status).toBe(201);
    });

    test("a connection holding a scoped account needs that scope to be revoked", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("rev-office");
      const operator = await seedUser(env.tenantId, "scoped-op", OPERATOR_KEYS);
      const connection = await seedConnection();

      await seedBoundAccount(
        connection,
        "10000023",
        { officeId: office },
        "tenant_wide"
      );

      const without = await revoke(connection, operator.token);

      expect(without.status).toBe(404);
      expect(await grantState(connection)).toBe("failed");

      await holdScope(operator.tenantUserId, office);

      expect((await revoke(connection, operator.token)).status).toBe(200);
      expect(await grantState(connection)).toBe("revoked");
    });

    test("the connections list hides a connection whose every account the caller cannot see", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("list-office");
      const operator = await seedUser(env.tenantId, "list-op", OPERATOR_KEYS);
      const visible = await seedConnection();
      const assignedAway = await seedConnection();
      const scopedAway = await seedConnection();
      const empty = await seedConnection();

      await seedBoundAccount(visible, "list-visible", null, "tenant_wide");

      const away = await seedBoundAccount(assignedAway, "list-away");

      await assign(away, env.ownerTenantUserId, "owner");
      await seedBoundAccount(
        scopedAway,
        "list-scoped",
        { officeId: office },
        "tenant_wide"
      );

      const list = (token: string) =>
        call<{ items: { id: string }[] }>(listConnections, {
          path: `${BASE}/connections`,
          token
        });
      const ids = (await list(operator.token)).body.data!.items.map(
        (c) => c.id
      );

      // `empty` has no account and was not started by this person: not theirs.
      expect(ids).toEqual([visible]);

      await holdScope(operator.tenantUserId, office);

      const withScope = (await list(operator.token)).body.data!.items.map(
        (c) => c.id
      );

      expect(withScope.sort()).toEqual([visible, scopedAway].sort());

      // The tenant administrator (unconfined, holds assignments.assign) is
      // break-glass over every connection of the tenant.
      const ownerIds = (await list(env.token)).body.data!.items.map(
        (c) => c.id
      );

      expect(ownerIds.sort()).toEqual(
        [visible, assignedAway, scopedAway, empty].sort()
      );
    });

    test("the accounts list and GET /accounts/{id} agree on business scope", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("acct-office");
      const operator = await seedUser(env.tenantId, "acct-op", OPERATOR_KEYS);
      const connection = await seedConnection();
      const open = await seedBoundAccount(
        connection,
        "acct-open",
        null,
        "tenant_wide"
      );
      const scoped = await seedBoundAccount(
        connection,
        "acct-scoped",
        { officeId: office },
        "tenant_wide"
      );

      const listed = async () =>
        (
          await call<{ items: Account[] }>(listAccounts, {
            path: `${BASE}/accounts`,
            token: operator.token
          })
        ).body.data!.items.map((item) => item.id);
      const read = async (id: string) =>
        (
          await call(getAccount, {
            path: `${BASE}/accounts/${id}`,
            params: { id },
            token: operator.token
          })
        ).status;

      expect(await listed()).toEqual([open]);
      expect(await read(scoped)).toBe(404);

      await holdScope(operator.tenantUserId, office);

      expect((await listed()).sort()).toEqual([open, scoped].sort());
      expect(await read(scoped)).toBe(200);
    });

    test("a business scope in a request is authorised and verified, never trusted", async () => {
      if (!handlerReady) return;

      const heldOffice = await seedOffice("held-office");
      const otherOffice = await seedOffice("other-office");
      const operator = await seedUser(env.tenantId, "mint-op", OPERATOR_KEYS);
      const create = (token: string, scope: unknown, external: string) =>
        register(external, token, { businessScope: scope });

      // Nobody holds a scope yet: the owner (unconfined) names one it does not
      // hold and is refused, and names none and is allowed (tenant-wide).
      expect(
        (await create(env.token, { type: "office", id: heldOffice }, "own-1"))
          .status
      ).toBe(403);
      expect((await register("own-2")).status).toBe(201);

      await holdScope(operator.tenantUserId, heldOffice);

      // Confined: another office is refused, so is omitting the scope.
      expect(
        (
          await create(
            operator.token,
            { type: "office", id: otherOffice },
            "op-1"
          )
        ).status
      ).toBe(403);
      expect((await register("op-2", operator.token)).status).toBe(403);

      // The held office resolves and is allowed.
      const minted = await create(
        operator.token,
        { type: "office", id: heldOffice },
        "op-3"
      );

      expect(minted.status).toBe(201);

      // A held assignment to a scope that does not exist is still refused.
      const ghost = crypto.randomUUID();

      await holdScope(operator.tenantUserId, ghost);

      const unresolved = await create(
        operator.token,
        { type: "office", id: ghost },
        "op-4"
      );

      expect(unresolved.status).toBe(422);
      expect(unresolved.body.error?.code).toBe("SCOPE_UNRESOLVED");

      // Nothing was written for the refusals.
      const written = (await admin()`
        SELECT external_id FROM awcms_channel_accounts
        WHERE external_id IN ('own-1', 'op-1', 'op-2', 'op-4')
      `) as unknown[];

      expect(written).toHaveLength(0);

      // OAuth start takes the same gate, before it reaches any provider.
      const start = (token: string, scope: unknown) =>
        call(startOAuth, {
          method: "POST",
          path: `${BASE}/connections/oauth/start`,
          token,
          body: { provider: "facebook", scopes: [], businessScope: scope }
        });

      expect(
        (await start(operator.token, { type: "office", id: otherOffice }))
          .status
      ).toBe(403);
      expect((await start(operator.token, null)).status).toBe(403);
      // Allowed through the gate, then refused for want of an installed connector.
      expect(
        (await start(operator.token, { type: "office", id: heldOffice })).status
      ).toBe(422);
    });
    const facebookPage = (
      externalId: string,
      connectionId: string,
      officeId: string | null
    ) => ({
      provider: "facebook",
      accountKind: "page",
      authMode: "oauth2",
      // A Facebook page id is numeric (ADR-0170 shape check).
      externalId: numericId(externalId),
      displayName: `Page ${externalId}`,
      connectionId,
      businessScope: officeId ? { type: "office", id: officeId } : null
    });
    const bind = (token: string, body: Record<string, unknown>) =>
      call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        token,
        body
      });

    test("H1: an operator of scope A cannot bind an account to scope B's connection, and the revocation cannot be vetoed", async () => {
      if (!handlerReady) return;

      const officeA = await seedOffice("h1-a");
      const officeB = await seedOffice("h1-b");
      const opA = await seedUser(env.tenantId, "h1-a", OPERATOR_KEYS);
      const opB = await seedUser(env.tenantId, "h1-b", OPERATOR_KEYS);

      await holdScope(opA.tenantUserId, officeA);
      await holdScope(opB.tenantUserId, officeB);

      const connection = await seedConnection({
        state: "active",
        officeId: officeB,
        connectedBy: opB.tenantUserId
      });

      // The PoC: A binds an account of its own scope to B's grant.
      const hijack = await bind(
        opA.token,
        facebookPage("h1-hijack", connection, officeA)
      );

      expect(hijack.status).toBe(422);
      expect(hijack.body.error?.code).toBe("CONNECTION_NOT_FOUND");

      const written = (await admin()`
        SELECT 1 FROM awcms_channel_accounts WHERE external_id = 'h1-hijack'
      `) as unknown[];

      expect(written).toHaveLength(0);

      // B (who holds the connection's scope) can bind.
      const mine = await bind(
        opB.token,
        facebookPage("h1-mine", connection, officeB)
      );

      expect(mine.status).toBe(201);

      // Someone else is assigned the account: no veto over the revocation.
      await assign(mine.body.data!.id, env.ownerTenantUserId, "owner");

      expect((await revoke(connection, opA.token)).status).toBe(404);
      expect(await grantState(connection)).toBe("active");

      const done = await revoke(connection, opB.token);

      expect(done.status).toBe(200);
      expect(done.body.data!.accountsRevoked).toBe(1);

      // The tenant administrator can revoke a scoped connection too.
      const other = await seedConnection({
        state: "active",
        officeId: officeB,
        connectedBy: opB.tenantUserId
      });

      await seedBoundAccount(other, "h1-other", { officeId: officeB });
      expect((await revoke(other, env.token)).status).toBe(200);
    });

    test("L5: a connection with no account belongs to whoever started it and to the administrator", async () => {
      if (!handlerReady) return;

      const starter = await seedUser(env.tenantId, "l5-start", OPERATOR_KEYS);
      const stranger = await seedUser(env.tenantId, "l5-other", OPERATOR_KEYS);
      const connection = await seedConnection({
        connectedBy: starter.tenantUserId
      });
      const seen = async (token: string) =>
        (
          await call<{ items: { id: string }[] }>(listConnections, {
            path: `${BASE}/connections`,
            token
          })
        ).body.data!.items.map((c) => c.id);

      expect(await seen(starter.token)).toEqual([connection]);
      expect(await seen(stranger.token)).toEqual([]);
      expect(await seen(env.token)).toEqual([connection]);

      expect((await revoke(connection, stranger.token)).status).toBe(404);
      expect(await grantState(connection)).toBe("failed");
      expect((await revoke(connection, starter.token)).status).toBe(200);
    });

    test("#1215 L5: having started a SCOPED connection is not authority once the scope is gone", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("L5-A");
      const starter = await seedUser(env.tenantId, "l5s-start", OPERATOR_KEYS);
      const connection = await seedConnection({
        officeId: office,
        connectedBy: starter.tenantUserId
      });
      const seen = async () =>
        (
          await call<{ items: { id: string }[] }>(listConnections, {
            path: `${BASE}/connections`,
            token: starter.token
          })
        ).body.data!.items.map((c) => c.id);

      // The stamp alone no longer lists, nor lets them revoke, a scoped connection.
      expect(await seen()).toEqual([]);
      expect((await revoke(connection, starter.token)).status).toBe(404);
      expect(await grantState(connection)).toBe("failed");

      // The scope, not the stamp, is the authority: holding it brings both back.
      await holdScope(starter.tenantUserId, office);
      expect(await seen()).toEqual([connection]);
      expect((await revoke(connection, starter.token)).status).toBe(200);
    });

    test("#1215 N3: the connection list is keyset-paged, follows the raw page and never skips or repeats", async () => {
      if (!handlerReady) return;

      const starter = await seedUser(env.tenantId, "n3-start", OPERATOR_KEYS);
      const all: string[] = [];

      for (let i = 0; i < 5; i += 1) {
        all.push(
          await seedConnection({
            connectedBy: i % 2 === 0 ? starter.tenantUserId : undefined
          })
        );
      }

      type Page = {
        items: { id: string }[];
        nextCursor: string | null;
      };
      const walk = async (token: string, limit: number) => {
        const ids: string[] = [];
        let cursor: string | null = null;
        let pages = 0;

        do {
          const query: string =
            `?limit=${limit}` +
            (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
          const response = await call<Page>(listConnections, {
            path: `${BASE}/connections${query}`,
            token
          });

          expect(response.status).toBe(200);
          ids.push(...response.body.data!.items.map((c) => c.id));
          cursor = response.body.data!.nextCursor;
          pages += 1;
        } while (cursor !== null && pages < 20);

        return { ids, pages };
      };

      // The administrator sees all five, newest first, over three pages of two.
      const admin5 = await walk(env.token, 2);

      expect(admin5.ids).toEqual([...all].reverse());
      expect(admin5.pages).toBe(3);

      // The starter sees only its own three: pages that lost rows to the
      // visibility rule are short, but nothing is skipped or repeated.
      const mine = await walk(starter.token, 2);

      expect(new Set(mine.ids).size).toBe(mine.ids.length);
      expect(mine.ids.sort()).toEqual([all[0]!, all[2]!, all[4]!].sort());

      const tampered = await call(listConnections, {
        path: `${BASE}/connections?cursor=not-a-cursor`
      });

      expect(tampered.status).toBe(400);
      expect(
        (await call(listConnections, { path: `${BASE}/connections?limit=0` }))
          .status
      ).toBe(400);
      expect(
        (await call(listConnections, { path: `${BASE}/connections?limit=101` }))
          .status
      ).toBe(400);
    });

    test("M-a: an ABAC deny on assignments.assign closes the assignment-visibility bypass", async () => {
      if (!handlerReady) return;

      const manager = await seedUser(env.tenantId, "ma-mgr", [
        ...OPERATOR_KEYS,
        "channel_accounts.assignments.assign"
      ]);
      const connection = await seedConnection();
      const account = await seedBoundAccount(connection, "ma-account");

      await assign(account, env.ownerTenantUserId, "owner");

      const read = () =>
        call(getAccount, {
          path: `${BASE}/accounts/${account}`,
          params: { id: account },
          token: manager.token
        });

      // Holding assignments.assign sees through the assignment...
      expect((await read()).status).toBe(200);

      // ...until an ABAC policy denies that action: the raw grant no longer counts.
      const policy = await call<{ policy: { id: string } }>(createPolicyRoute, {
        method: "POST",
        path: "/api/v1/access/policies",
        body: {
          policyCode: "test.deny-channel-assign",
          effect: "deny",
          moduleKey: "channel_accounts",
          activityCode: "assignments",
          action: "assign",
          conditions: { allOf: [] }
        }
      });

      expect(policy.status).toBe(200);

      const enabled = await call(enablePolicy, {
        method: "POST",
        path: `/api/v1/access/policies/${policy.body.data!.policy.id}/enable`,
        params: { id: policy.body.data!.policy.id }
      });

      expect(enabled.status).toBe(200);
      expect((await read()).status).toBe(404);
    });

    /** The API refuses an assignment on a scoped account to someone outside the scope; the fixture writes it directly. */
    async function assignDirect(
      accountId: string,
      tenantUserId: string,
      kind: string
    ) {
      await admin()`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind)
        VALUES (${env.tenantId}, ${accountId}, ${tenantUserId}, ${kind})
      `;
    }

    test("#1215 M1/L1: holding one business scope does not take the administrator's break-glass away, and an unconfined one still has it", async () => {
      if (!handlerReady) return;

      const officeA = await seedOffice("m1-a");
      const officeB = await seedOffice("m1-b");
      const opB = await seedUser(env.tenantId, "m1-b", OPERATOR_KEYS);

      await holdScope(opB.tenantUserId, officeB);

      const connection = () =>
        seedConnection({
          state: "active",
          officeId: officeB,
          connectedBy: opB.tenantUserId
        });
      const unconfined = await connection();
      const guarded = await connection();
      const idsFor = async (token: string) =>
        (
          await call<{ items: { id: string }[] }>(listConnections, {
            path: `${BASE}/connections`,
            token
          })
        ).body.data!.items.map((c) => c.id);

      // Someone else owns the only account, so only break-glass can reach it.
      for (const id of [unconfined, guarded]) {
        const account = await seedBoundAccount(id, `m1-${id}`, {
          officeId: officeB
        });

        await assignDirect(account, opB.tenantUserId, "owner");
      }

      // L1, the "not confined" side: the owner holds no scope at all.
      expect((await idsFor(env.token)).sort()).toEqual(
        [unconfined, guarded].sort()
      );
      expect((await revoke(unconfined, env.token)).status).toBe(200);

      // M1: now the owner is given scope A (and nothing else). Scope B's
      // connection stays reachable: break-glass is decided by the chokepoint on
      // the tenant-level permission, not by the existence of a scope row.
      await holdScope(env.ownerTenantUserId, officeA);

      expect((await idsFor(env.token)).sort()).toEqual(
        [unconfined, guarded].sort()
      );
      expect((await revoke(guarded, env.token)).status).toBe(200);
      expect(await grantState(guarded)).toBe("revoked");
    });

    test("#1215 M2: a colleague of the same scope cannot borrow the token of a connection whose accounts are someone else's", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("m2-office");
      const first = await seedUser(env.tenantId, "m2-first", OPERATOR_KEYS);
      const second = await seedUser(env.tenantId, "m2-second", OPERATOR_KEYS);

      await holdScope(first.tenantUserId, office);
      await holdScope(second.tenantUserId, office);

      const connection = await seedConnection({
        state: "active",
        officeId: office,
        connectedBy: first.tenantUserId
      });
      const bound = await seedBoundAccount(connection, "m2-bound", {
        officeId: office
      });

      await assignDirect(bound, first.tenantUserId, "owner");

      const withdrawn = (await admin()`
        SELECT count(*)::int AS n FROM awcms_channel_accounts
        WHERE connection_id = ${connection}
      `) as { n: number }[];

      // The second holder of the scope shares it, but is not an owner of the
      // account bound to the connection: refused like an unknown connection.
      const borrowed = await bind(
        second.token,
        facebookPage("m2-borrow", connection, office)
      );
      const unknown = await bind(
        second.token,
        facebookPage("m2-borrow", crypto.randomUUID(), office)
      );

      expect(borrowed.status).toBe(422);
      expect(borrowed.body).toEqual(unknown.body);

      const after = (await admin()`
        SELECT count(*)::int AS n FROM awcms_channel_accounts
        WHERE connection_id = ${connection}
      `) as { n: number }[];

      expect(after[0]!.n).toBe(withdrawn[0]!.n);

      // The owner of the bound account may extend its own connection; so may the
      // tenant administrator.
      expect(
        (await bind(first.token, facebookPage("m2-mine", connection, office)))
          .status
      ).toBe(201);
      // A tenant-wide account on this scoped connection is refused by
      // containment even for the administrator (#1215)...
      expect(
        (await bind(env.token, facebookPage("m2-wide", connection, null)))
          .status
      ).toBe(422);

      // ...who binds an account of the connection's own scope (an account's
      // scope is authorised through the chokepoint too, so the administrator
      // holds the scope first).
      await holdScope(env.ownerTenantUserId, office);
      expect(
        (await bind(env.token, facebookPage("m2-admin", connection, office)))
          .status
      ).toBe(201);
    });

    test("#1215 M3: one GET /connections writes a decision-log row count that does not grow with the connections", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("m3-office");
      const operator = await seedUser(env.tenantId, "m3-op", OPERATOR_KEYS);

      await holdScope(operator.tenantUserId, office);

      const rowsWrittenByOneList = async () => {
        const count = async () =>
          (
            (await admin()`
              SELECT count(*)::int AS n FROM awcms_abac_decision_logs
              WHERE tenant_id = ${env.tenantId}
            `) as { n: number }[]
          )[0]!.n;
        const before = await count();
        const list = await call<{ items: { id: string }[] }>(listConnections, {
          path: `${BASE}/connections`,
          token: operator.token
        });

        expect(list.status).toBe(200);

        return {
          rows: (await count()) - before,
          listed: list.body.data!.items.length
        };
      };
      const addScopedConnections = async (howMany: number, tag: string) => {
        for (let i = 0; i < howMany; i += 1) {
          const id = await seedConnection({
            state: "active",
            officeId: office
          });

          await seedBoundAccount(id, `m3-${tag}-${i}`, { officeId: office });

          // Not visible through any account (none): reached only through the
          // per-connection break-glass check, the path that used to log per row.
          await seedConnection({ state: "active", officeId: office });
        }
      };

      await addScopedConnections(2, "few");

      const few = await rowsWrittenByOneList();

      await addScopedConnections(10, "many");

      const many = await rowsWrittenByOneList();

      expect(few.listed).toBe(4);
      expect(many.listed).toBe(24);
      expect(many.rows).toBe(few.rows);
      expect(many.rows).toBeLessThanOrEqual(6);
    });

    test("#1215 L2: a connection of another provider answers the same as one that does not exist", async () => {
      if (!handlerReady) return;

      const connection = await seedConnection({ state: "active" });
      const mismatched = await call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body: {
          provider: "instagram",
          accountKind: "professional_account",
          authMode: "oauth2",
          externalId: "20000000123",
          displayName: "Page l2",
          connectionId: connection
        }
      });
      const unknown = await call<Account>(createAccount, {
        method: "POST",
        path: `${BASE}/accounts`,
        body: {
          provider: "instagram",
          accountKind: "professional_account",
          authMode: "oauth2",
          externalId: "20000000123",
          displayName: "Page l2",
          connectionId: crypto.randomUUID()
        }
      });

      expect(mismatched.status).toBe(422);
      expect(mismatched.body).toEqual(unknown.body);
      expect(mismatched.body.error?.code).toBe("CONNECTION_NOT_FOUND");
    });

    test("#1215 containment: the account's scope must lie inside the connection's scope, and the administrator is no exception", async () => {
      if (!handlerReady) return;

      const officeA = await seedOffice("cont-a");
      const officeB = await seedOffice("cont-b");
      const scopedB = await seedConnection({
        state: "active",
        officeId: officeB
      });
      const wide = await seedConnection({ state: "active" });

      const writtenFor = async (externalId: string) =>
        (
          (await admin()`
            SELECT 1 FROM awcms_channel_accounts WHERE external_id = ${externalId}
          `) as unknown[]
        ).length;

      // The PoC of the audit: the administrator mints a tenant-wide (or scope-A)
      // account on scope B's token. Refused like an unknown connection, written nowhere.
      const unknown = await bind(
        env.token,
        facebookPage("cont-unknown", crypto.randomUUID(), null)
      );

      const expectRefused = async (
        id: string,
        connectionId: string,
        officeId: string | null
      ) => {
        const refused = await bind(
          env.token,
          facebookPage(id, connectionId, officeId)
        );

        expect(refused.status).toBe(422);
        expect(refused.body.error?.code).toBe("CONNECTION_NOT_FOUND");
        expect(refused.body.error).toEqual(unknown.body.error);
        expect(await writtenFor(id)).toBe(0);
      };

      await expectRefused("cont-wide-on-b", scopedB, null);

      // A tenant-wide account may bind ONLY a tenant-wide connection.
      expect(
        (await bind(env.token, facebookPage("cont-wide-on-wide", wide, null)))
          .status
      ).toBe(201);

      // Naming a scope needs holding it (the chokepoint), so the administrator
      // holds both; the containment rule is what stops the cross-scope binding.
      // (Holding a scope also confines CREATION: no more tenant-wide accounts.)
      await holdScope(env.ownerTenantUserId, officeA);
      await holdScope(env.ownerTenantUserId, officeB);
      await expectRefused("cont-a-on-b", scopedB, officeA);

      // A scope-B account may bind scope B's connection, or a tenant-wide one.
      expect(
        (await bind(env.token, facebookPage("cont-b-on-b", scopedB, officeB)))
          .status
      ).toBe(201);
      expect(
        (await bind(env.token, facebookPage("cont-b-on-wide", wide, officeB)))
          .status
      ).toBe(201);

      // The audit row names the internal connection id (a UUID, no external id).
      const audit = (await admin()`
        SELECT attributes FROM awcms_audit_events
        WHERE action = 'channel_accounts.account.create'
          AND resource_id = (SELECT id::text FROM awcms_channel_accounts WHERE external_id = ${numericId("cont-b-on-b")})
      `) as { attributes: Record<string, unknown> }[];

      expect(audit[0]!.attributes.connectionId).toBe(scopedB);
    });

    test("#1215 containment: a scope-A operator may bind a tenant-wide connection it started, but never a tenant-wide account to a scoped one", async () => {
      if (!handlerReady) return;

      const officeA = await seedOffice("cont2-a");
      const operator = await seedUser(env.tenantId, "cont2-a", OPERATOR_KEYS);

      await holdScope(operator.tenantUserId, officeA);

      const mine = await seedConnection({
        state: "active",
        connectedBy: operator.tenantUserId
      });
      const scopedA = await seedConnection({
        state: "active",
        officeId: officeA,
        connectedBy: operator.tenantUserId
      });

      expect(
        (
          await bind(
            operator.token,
            facebookPage("cont2-a-wide", mine, officeA)
          )
        ).status
      ).toBe(201);
      expect(
        (
          await bind(
            operator.token,
            facebookPage("cont2-a-a", scopedA, officeA)
          )
        ).status
      ).toBe(201);
      // Tenant-wide account on a scope-A connection: refused (a confined
      // operator may not mint a tenant-wide account at all).
      expect(
        (await bind(operator.token, facebookPage("cont2-w-a", scopedA, null)))
          .status
      ).toBe(403);
    });

    test("#1215 LOW-1 (ADR-0080): a permission key conferred by a SCOPED grant does not make the holder the tenant administrator", async () => {
      if (!handlerReady) return;

      const office = await seedOffice("low1-office");
      const holder = await seedUser(env.tenantId, "low1", [
        "channel_accounts.accounts.read",
        "channel_accounts.assignments.assign"
      ]);
      const connection = await seedConnection({ state: "active" });
      const account = await seedBoundAccount(connection, "low1-acc");

      await assignDirect(account, env.ownerTenantUserId, "owner");

      const read = () =>
        call(getAccount, {
          path: `${BASE}/accounts/${account}`,
          params: { id: account },
          token: holder.token
        });

      // A TENANT-wide grant of assignments.assign: the administrator's bypass.
      expect((await read()).status).toBe(200);

      // The same grant re-scoped to one office confers the key to the chokepoint
      // (ADR-0080 keeps the key tenant-level) but must NOT carry the bypass.
      await admin()`
        UPDATE awcms_access_policies
        SET scope_type = 'office', scope_id = ${office}
        WHERE tenant_id = ${env.tenantId}
          AND tenant_user_id = ${holder.tenantUserId}
      `;

      expect((await read()).status).toBe(404);
    });

    test("#1215 LOW-2: a connection id answers identically whether it exists or not, for every shape", async () => {
      if (!handlerReady) return;

      const operator = await seedUser(env.tenantId, "low2", OPERATOR_KEYS);
      const connection = await seedConnection({ state: "active" });
      const answer = async (authMode: string, connectionId: string) => {
        const response = await call<Account>(createAccount, {
          method: "POST",
          path: `${BASE}/accounts`,
          token: operator.token,
          body: {
            provider: "starsender",
            accountKind: "device",
            authMode,
            externalId: `low2-${authMode}`,
            displayName: "Device low2",
            connectionId
          }
        });

        return { status: response.status, error: response.body.error };
      };

      for (const authMode of ["device_key", "api_token"]) {
        const real = await answer(authMode, connection);
        const nonexistent = await answer(authMode, crypto.randomUUID());

        expect(real).toEqual(nonexistent);
        expect(real.status).toBe(422);
      }
    });

    test("#1215 audit LOW-1: replaying an Idempotency-Key does not tell a known connection from an unknown one", async () => {
      if (!handlerReady) return;

      const operator = await seedUser(
        env.tenantId,
        "low1-replay",
        OPERATOR_KEYS
      );
      const stranger = await seedUser(
        env.tenantId,
        "low1-stranger",
        OPERATOR_KEYS
      );
      // A real, empty connection started by someone else: the operator is refused.
      const refused = await seedConnection({
        state: "active",
        connectedBy: stranger.tenantUserId
      });
      const replay = async (connectionId: string) => {
        const key = crypto.randomUUID();
        const first = await call<Account>(createAccount, {
          method: "POST",
          path: `${BASE}/accounts`,
          token: operator.token,
          idempotencyKey: key,
          body: {
            provider: "starsender",
            accountKind: "device",
            authMode: "device_key",
            externalId: `low1-first-${key}`,
            displayName: "Device low1 first"
          }
        });

        expect(first.status).toBe(201);

        const second = await call<Account>(createAccount, {
          method: "POST",
          path: `${BASE}/accounts`,
          token: operator.token,
          idempotencyKey: key,
          body: {
            provider: "facebook",
            accountKind: "page",
            authMode: "oauth2",
            externalId: numericId(`low1-second-${key}`),
            displayName: "Page low1 second",
            connectionId
          }
        });

        return { status: second.status, error: second.body.error };
      };

      const known = await replay(refused);
      const unknown = await replay(crypto.randomUUID());

      expect(known).toEqual(unknown);
      expect(known.status).toBe(422);
    });

    test("#1215 LOW-3: binding to an empty tenant-wide connection needs the revoke authority, creator or administrator", async () => {
      if (!handlerReady) return;

      const starter = await seedUser(env.tenantId, "low3-start", OPERATOR_KEYS);
      const stranger = await seedUser(
        env.tenantId,
        "low3-other",
        OPERATOR_KEYS
      );
      const connection = await seedConnection({
        state: "active",
        connectedBy: starter.tenantUserId
      });

      expect(
        (await bind(stranger.token, facebookPage("low3-s", connection, null)))
          .status
      ).toBe(422);
      expect(
        (await bind(starter.token, facebookPage("low3-c", connection, null)))
          .status
      ).toBe(201);
    });

    test("#1215 LOW-3: an administrator listing connections of many scopes writes no per-scope decision rows", async () => {
      if (!handlerReady) return;

      const rowsOfOneList = async () => {
        const count = async () =>
          (
            (await admin()`
              SELECT count(*)::int AS n FROM awcms_abac_decision_logs
              WHERE tenant_id = ${env.tenantId}
            `) as { n: number }[]
          )[0]!.n;
        const before = await count();
        const list = await call<{ items: { id: string }[] }>(listConnections, {
          path: `${BASE}/connections`
        });

        expect(list.status).toBe(200);

        return {
          rows: (await count()) - before,
          listed: list.body.data!.items.length
        };
      };

      for (let i = 0; i < 2; i += 1) {
        await seedConnection({
          state: "active",
          officeId: await seedOffice(`low3-s${i}`)
        });
      }

      const few = await rowsOfOneList();

      for (let i = 2; i < 8; i += 1) {
        await seedConnection({
          state: "active",
          officeId: await seedOffice(`low3-s${i}`)
        });
      }

      const many = await rowsOfOneList();

      expect(few.listed).toBe(2);
      expect(many.listed).toBe(8);
      expect(many.rows).toBe(few.rows);
    });

    test("M-b: a credential written under an upper-case tenant header rekeys under the canonical id", async () => {
      if (!handlerReady) return;

      const id = (await register("case-dev")).body.data!.id;
      const holder = await seedUser(
        env.tenantId,
        "case",
        ["channel_accounts.credentials.manage"],
        { enrolled: true, steppedUp: true }
      );
      const written = await call(putCredential, {
        method: "PUT",
        path: `${BASE}/accounts/${id}/credential`,
        params: { id },
        token: holder.token,
        tenantId: env.tenantId.toUpperCase(),
        body: { secret: CANARY }
      });

      expect(written.status).toBe(200);

      const rotated = resolveChannelSecretsRing({
        CHANNEL_SECRETS_ENCRYPTION_KEYS: `k2:${Buffer.from(
          Array.from({ length: 32 }, (_, i) => (i * 17 + 5) % 251)
        ).toString("base64")},${RING}`
      } as unknown as NodeJS.ProcessEnv);

      if (!rotated.ok) throw new Error(rotated.reason);

      expect(
        await rekeyChannelSecretsForTenant(
          getHandlerDatabaseClient(),
          env.tenantId,
          rotated
        )
      ).toMatchObject({ rekeyed: 1, undecryptable: 0, remaining: 0 });
    });
  });

  describe("provider risk acknowledgements and device attestation (Issue #1142)", () => {
    const approve = () =>
      overrideRiskAcknowledgementCatalogueForTests({
        starsender: {
          ...resolveRiskAcknowledgement("starsender").entry,
          approval: {
            approvedBy: "business owner (test fixture)",
            approvedOn: "2026-11-10",
            reference: "fixture"
          }
        }
      });
    const version = () =>
      resolveRiskAcknowledgement("starsender").entry.textVersion;
    const ack = (token: string | null | undefined, key?: string | null) =>
      call<{ id: string; textVersion: string }>(acknowledgeRiskRoute, {
        method: "POST",
        path: `${BASE}/risk-acknowledgements`,
        token,
        idempotencyKey: key,
        body: { provider: "starsender", textVersion: version() }
      });
    const person = (label: string) =>
      seedUser(env.tenantId, label, [
        "channel_accounts.risk_acknowledgements.read",
        "channel_accounts.risk_acknowledgements.create",
        "channel_accounts.risk_acknowledgements.revoke",
        "channel_accounts.accounts.create"
      ]);

    beforeEach(() => {
      process.env.WHATSAPP_STARSENDER_ENABLED = "true";
    });

    afterEach(() => {
      overrideRiskAcknowledgementCatalogueForTests(null);
      delete process.env.WHATSAPP_STARSENDER_ENABLED;
    });

    test("the shipped text is approved, and with the adapter flag off nothing can be acknowledged", async () => {
      if (!handlerReady) return;

      delete process.env.WHATSAPP_STARSENDER_ENABLED;

      const who = await person("flag-off");
      const read = await call<{
        approved: boolean;
        textVersion: string;
        text: { en: string; id: string };
        acknowledgements: unknown[];
      }>(listRiskAcknowledgementsRoute, {
        path: `${BASE}/risk-acknowledgements`,
        query: "provider=starsender",
        token: who.token
      });

      expect(read.status).toBe(200);
      expect(read.body.data!.approved).toBe(true);
      expect(read.body.data!.text.en).toContain("UNOFFICIAL");
      expect(read.body.data!.text.id).toContain("TIDAK RESMI");
      expect(read.body.data!.acknowledgements).toEqual([]);

      const refused = await ack(who.token);

      expect([refused.status, refused.body.error?.code]).toEqual([
        503,
        "PROVIDER_ADAPTER_DISABLED"
      ]);

      const rows = (await admin()`
        SELECT count(*)::int AS n FROM awcms_channel_provider_risk_acknowledgements
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(0);
      expect(
        (
          await call(listRiskAcknowledgementsRoute, {
            path: `${BASE}/risk-acknowledgements`,
            query: "provider=whatsapp_cloud",
            token: who.token
          })
        ).status
      ).toBe(400);
    });

    test("approved: the caller acknowledges for THEMSELVES, idempotently, audited at warning without secrets; a body naming another person is refused", async () => {
      if (!handlerReady) return;

      approve();

      const who = await person("signer");
      const key = nextKey();
      const first = await ack(who.token, key);

      expect(first.status).toBe(201);
      expect(first.body.data!.textVersion).toBe(version());

      const replay = await ack(who.token, key);

      expect(replay.status).toBe(201);
      expect(replay.body.data!.id).toBe(first.body.data!.id);

      const other = await ack(who.token);

      expect(other.status).toBe(200);
      expect(other.body.data!.id).toBe(first.body.data!.id);

      const conflict = await call(acknowledgeRiskRoute, {
        method: "POST",
        path: `${BASE}/risk-acknowledgements`,
        token: who.token,
        idempotencyKey: key,
        body: { provider: "starsender", textVersion: "something-else" }
      });

      expect(conflict.status).toBe(409);
      expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

      const forged = await call(acknowledgeRiskRoute, {
        method: "POST",
        path: `${BASE}/risk-acknowledgements`,
        token: who.token,
        body: {
          provider: "starsender",
          textVersion: version(),
          tenantUserId: env.ownerTenantUserId
        }
      });

      expect(forged.status).toBe(400);

      const stale = await call(acknowledgeRiskRoute, {
        method: "POST",
        path: `${BASE}/risk-acknowledgements`,
        token: who.token,
        body: { provider: "starsender", textVersion: "an-older-version" }
      });

      expect(stale.status).toBe(409);
      expect(stale.body.error?.code).toBe("RISK_TEXT_VERSION_STALE");
      expect(
        (
          await call(acknowledgeRiskRoute, {
            method: "POST",
            path: `${BASE}/risk-acknowledgements`,
            token: who.token,
            idempotencyKey: null,
            body: { provider: "starsender", textVersion: version() }
          })
        ).status
      ).toBe(400);

      const rows = (await admin()`
        SELECT tenant_user_id FROM awcms_channel_provider_risk_acknowledgements
      `) as { tenant_user_id: string }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.tenant_user_id).toBe(who.tenantUserId);

      const audit = (await admin()`
        SELECT severity, action FROM awcms_audit_events
        WHERE action = 'channel_accounts.risk_acknowledgement.create'
      `) as { severity: string; action: string }[];

      // One row: the replay and the second acknowledgement wrote none.
      expect(audit).toEqual([
        {
          severity: "warning",
          action: "channel_accounts.risk_acknowledgement.create"
        }
      ]);
    });

    test("audit M4: a person who HAS an MFA factor needs a fresh step-up to acknowledge and to attest; one with no factor is not locked out", async () => {
      if (!handlerReady) return;

      approve();
      process.env.WHATSAPP_STARSENDER_ENABLED = "true";

      const permissions = [
        "channel_accounts.risk_acknowledgements.create",
        "channel_accounts.accounts.create"
      ];
      const stale = await seedUser(env.tenantId, "stale", permissions, {
        enrolled: true,
        steppedUp: false
      });
      const fresh = await seedUser(env.tenantId, "fresh", permissions, {
        enrolled: true,
        steppedUp: true
      });
      const noFactor = await seedUser(env.tenantId, "nofactor", permissions);
      const device = (await register("stepup-dev")).body.data!;
      const attest = (token: string) =>
        call(attestDeviceRoute, {
          method: "POST",
          path: `${BASE}/accounts/${device.id}/attest-device`,
          params: { id: device.id },
          token
        });

      const refusedAck = await ack(stale.token);

      expect(refusedAck.status).toBe(403);
      expect(refusedAck.body.error?.code).toBe("STEP_UP_REQUIRED");

      const refusedAttest = await attest(stale.token);

      expect(refusedAttest.status).toBe(403);
      expect(refusedAttest.body.error?.code).toBe("STEP_UP_REQUIRED");

      const rows = (await admin()`
        SELECT count(*)::int AS n FROM awcms_channel_provider_risk_acknowledgements
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(0);
      expect((await ack(fresh.token)).status).toBe(201);
      expect((await ack(noFactor.token)).status).toBe(201);

      // The step-up gate is passed (the attestation then stops at "no credential",
      // which is its own, later refusal).
      const afterStepUp = await attest(fresh.token);

      expect(afterStepUp.status).toBe(422);
      expect(afterStepUp.body.error?.code).toBe("CREDENTIAL_REQUIRED");
    });

    test("revoke is audited at warning; an unknown id is a 404; the list shows the stamp and who revoked", async () => {
      if (!handlerReady) return;

      approve();

      const who = await person("revoker");
      const made = await ack(who.token);
      const id = made.body.data!.id;
      const revoke = (target: string) =>
        call<{
          acknowledgement: {
            revokedAt: string | null;
            revokedBy: string | null;
          };
          degradedAccounts: number;
        }>(revokeRiskAcknowledgementRoute, {
          method: "POST",
          path: `${BASE}/risk-acknowledgements/${target}/revoke`,
          params: { id: target },
          token: who.token
        });

      expect((await revoke(crypto.randomUUID())).status).toBe(404);
      expect(
        (
          await call(revokeRiskAcknowledgementRoute, {
            method: "POST",
            path: `${BASE}/risk-acknowledgements/not-a-uuid/revoke`,
            params: { id: "not-a-uuid" },
            token: who.token
          })
        ).status
      ).toBe(400);

      const done = await revoke(id);

      expect(done.status).toBe(200);
      expect(done.body.data!.acknowledgement.revokedBy).toBe(who.tenantUserId);
      expect(done.body.data!.degradedAccounts).toBe(0);

      const audit = (await admin()`
        SELECT severity FROM awcms_audit_events
        WHERE action = 'channel_accounts.risk_acknowledgement.revoke'
      `) as { severity: string }[];

      expect(audit).toEqual([{ severity: "warning" }]);
    });

    test("attest-device: off by default (503 after authorization); with the flag, the caller's own acknowledgement and a credential it connects, as operator-attested, audited at warning", async () => {
      if (!handlerReady) return;

      approve();

      const who = await person("attester");
      const bystander = await person("bystander");
      const device = (await register("attest-dev")).body.data!;
      const attest = (token: string, id = device.id) =>
        call<{ status: string; basis: string; changed: boolean }>(
          attestDeviceRoute,
          {
            method: "POST",
            path: `${BASE}/accounts/${id}/attest-device`,
            params: { id },
            token
          }
        );

      // No permission: 403, and it learns nothing about the switch.
      const noRole = await seedUser(env.tenantId, "norole-attest", []);

      expect((await attest(noRole.token)).status).toBe(403);

      delete process.env.WHATSAPP_STARSENDER_ENABLED;

      const off = await attest(who.token);

      expect(off.status).toBe(503);
      expect(off.body.error?.code).toBe("PROVIDER_ADAPTER_DISABLED");

      process.env.WHATSAPP_STARSENDER_ENABLED = "true";

      // No acknowledgement of the CALLER yet, and no credential.
      expect((await attest(who.token)).status).toBe(422);

      await ack(who.token);

      const noKey = await attest(who.token);

      expect(noKey.status).toBe(422);
      expect(noKey.body.error?.code).toBe("CREDENTIAL_REQUIRED");

      const holder = await seedUser(
        env.tenantId,
        "keyholder",
        ["channel_accounts.credentials.manage"],
        { enrolled: true, steppedUp: true }
      );

      expect((await credential(device.id, CANARY, holder.token)).status).toBe(
        200
      );

      // A bystander who never acknowledged cannot attest on the strength of the
      // signer's acknowledgement.
      const refused = await attest(bystander.token);

      expect(refused.status).toBe(422);
      expect(refused.body.error?.code).toBe("RISK_ACKNOWLEDGEMENT_REQUIRED");

      const done = await attest(who.token);

      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({
        status: "connected",
        basis: "operator_attested",
        changed: true
      });
      expect((await attest(who.token)).body.data!.changed).toBe(false);

      const health = await call<{
        status: string;
        health: { reasonCode: string };
      }>(getHealth, {
        path: `${BASE}/accounts/${device.id}/health`,
        params: { id: device.id }
      });

      expect(health.body.data!.status).toBe("connected");
      expect(health.body.data!.health.reasonCode).toBe("OPERATOR_ATTESTED");

      const audit = (await admin()`
        SELECT severity, message FROM awcms_audit_events
        WHERE action = 'channel_accounts.device.attest'
      `) as { severity: string; message: string }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.severity).toBe("warning");
      expect(audit[0]!.message).toContain("not verified by the provider");
      expect(await everythingPersisted()).not.toContain(CANARY);
    });
  });
  describe("explicit access mode and the last owner (Issue #1215 M-c)", () => {
    type Assignment = { id: string; tenantUserId: string; kind: string };

    const readAccount = (id: string, token: string) =>
      call<Account>(getAccount, {
        path: `${BASE}/accounts/${id}`,
        params: { id },
        token
      });
    const assignments = async (id: string) =>
      (
        await call<{ items: Assignment[] }>(listAssignments, {
          path: `${BASE}/accounts/${id}/assignments`,
          params: { id }
        })
      ).body.data!.items;
    const setMode = (id: string, mode: string, token?: string) =>
      call<{ accountId: string; accessMode: string }>(putAccessMode, {
        method: "PUT",
        path: `${BASE}/accounts/${id}/access-mode`,
        params: { id },
        token,
        body: { mode }
      });
    const assignRoute = (id: string, tenantUserId: string, kind: string) =>
      call<Assignment>(postAssignment, {
        method: "POST",
        path: `${BASE}/accounts/${id}/assignments`,
        params: { id },
        body: { tenantUserId, kind }
      });
    const unassign = (id: string, assignmentId: string) =>
      call(removeAssignment, {
        method: "DELETE",
        path: `${BASE}/accounts/${id}/assignments/${assignmentId}`,
        params: { id, assignmentId }
      });
    const closed = async (externalId: string) =>
      (await register(externalId, undefined, {}, undefined, { open: false }))
        .body.data!.id;
    /** The SQLSTATE and message of a statement the database must refuse. */
    async function refusedBy(statement: Promise<unknown>) {
      try {
        await statement;
      } catch (error) {
        return error as { errno?: string; message: string };
      }

      return null;
    }
    const orphanAudits = async (id: string) =>
      (
        (await admin()`
          SELECT severity FROM awcms_audit_events
          WHERE action = 'channel_accounts.account.owner_orphaned'
            AND resource_id = ${id}
        `) as { severity: string }[]
      ).length;

    test("a new account is `assigned`, its creator is its first owner, and a colleague who is not an assignee does not see it", async () => {
      if (!handlerReady) return;

      const creator = await seedUser(env.tenantId, "mc-creator", [
        "channel_accounts.accounts.create",
        "channel_accounts.accounts.read"
      ]);
      const colleague = await seedUser(env.tenantId, "mc-colleague", [
        "channel_accounts.accounts.read"
      ]);
      const created = await register("mc-new", creator.token, {}, undefined, {
        open: false
      });

      expect(created.status).toBe(201);

      const id = created.body.data!.id;

      expect(created.body.data!.accessMode).toBe("assigned");
      expect(
        (await assignments(id)).map((a) => [a.tenantUserId, a.kind])
      ).toEqual([[creator.tenantUserId, "owner"]]);
      expect((await readAccount(id, creator.token)).status).toBe(200);
      expect((await readAccount(id, colleague.token)).status).toBe(404);
      // The tenant administrator is the break-glass.
      expect((await readAccount(id, env.token)).status).toBe(200);
    });

    test("#1215 N3: the assignment list is keyset-paged, oldest first", async () => {
      if (!handlerReady) return;

      const id = await closed("n3-assign");
      const people: string[] = [];

      for (let i = 0; i < 4; i += 1) {
        const user = await seedUser(env.tenantId, `n3-a${i}`, [
          "channel_accounts.accounts.read"
        ]);

        people.push(user.tenantUserId);
        expect(
          (await assignRoute(id, user.tenantUserId, "viewer")).status
        ).toBe(200);
      }

      const full = await assignments(id);

      expect(full.length).toBeGreaterThanOrEqual(4);

      const ids: string[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const query: string =
          "?limit=2" + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
        const response = await call<{
          items: Assignment[];
          nextCursor: string | null;
        }>(listAssignments, {
          path: `${BASE}/accounts/${id}/assignments${query}`,
          params: { id }
        });

        expect(response.status).toBe(200);
        expect(response.body.data!.items.length).toBeLessThanOrEqual(2);
        ids.push(...response.body.data!.items.map((a) => a.id));
        cursor = response.body.data!.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 20);

      expect(ids).toEqual(full.map((a) => a.id));
      expect(pages).toBe(Math.ceil(full.length / 2));
      expect(
        (
          await call(listAssignments, {
            path: `${BASE}/accounts/${id}/assignments?cursor=bogus`,
            params: { id }
          })
        ).status
      ).toBe(400);
    });

    test("an assigned account whose assignees are all gone is administrators-only, never open", async () => {
      if (!handlerReady) return;

      const id = await closed("mc-orphan");
      const colleague = await seedUser(env.tenantId, "mc-orph-c", [
        "channel_accounts.accounts.read"
      ]);

      await admin()`DELETE FROM awcms_channel_account_assignments WHERE account_id = ${id}`;

      expect((await readAccount(id, colleague.token)).status).toBe(404);
      expect((await readAccount(id, env.token)).status).toBe(200);

      const listed = await call<{ items: Account[] }>(listAccounts, {
        path: `${BASE}/accounts`,
        token: colleague.token
      });

      expect(listed.body.data!.items.map((a) => a.id)).not.toContain(id);
    });

    test("the last owner cannot be removed or demoted through the API; with a second owner each can go in turn", async () => {
      if (!handlerReady) return;

      const id = await closed("mc-last");
      const other = await seedUser(env.tenantId, "mc-other", []);
      const [first] = await assignments(id);

      // The only owner: refused, and the row is still there.
      const removeLast = await unassign(id, first!.id);

      expect(removeLast.status).toBe(409);
      expect(removeLast.body.error?.code).toBe("LAST_OWNER");

      const demote = await assignRoute(id, first!.tenantUserId, "viewer");

      expect(demote.status).toBe(409);
      expect(demote.body.error?.code).toBe("LAST_OWNER");
      expect((await assignments(id)).map((a) => a.kind)).toEqual(["owner"]);

      // A non-owner assignee is not an owner: removing it is allowed.
      const viewer = await assignRoute(id, other.tenantUserId, "viewer");

      expect(viewer.status).toBe(200);
      expect((await unassign(id, viewer.body.data!.id)).status).toBe(200);

      // Two owners: one may be demoted, then the remaining one is the last.
      const second = await assignRoute(id, other.tenantUserId, "owner");

      expect(second.status).toBe(200);
      expect(
        (await assignRoute(id, first!.tenantUserId, "operator")).status
      ).toBe(200);
      expect((await unassign(id, second.body.data!.id)).status).toBe(409);
    });

    test("tenant_wide has no last-owner rule, and switching back to assigned needs an owner", async () => {
      if (!handlerReady) return;

      const id = await closed("mc-wide");
      const [owner] = await assignments(id);

      expect((await setMode(id, "tenant_wide")).status).toBe(200);
      expect((await unassign(id, owner!.id)).status).toBe(200);

      const refused = await setMode(id, "assigned");

      expect(refused.status).toBe(422);
      expect(refused.body.error?.code).toBe("OWNER_REQUIRED");
      expect((await assignRoute(id, owner!.tenantUserId, "owner")).status).toBe(
        200
      );
      expect((await setMode(id, "assigned")).status).toBe(200);
    });

    test("the access-mode endpoint needs assignments.assign, is idempotent, and audits only a real change at warning", async () => {
      if (!handlerReady) return;

      const id = await closed("mc-mode");
      const reader = await seedUser(env.tenantId, "mc-mode-r", [
        "channel_accounts.accounts.read"
      ]);
      const audits = async () =>
        (await admin()`
          SELECT severity, attributes FROM awcms_audit_events
          WHERE action = 'channel_accounts.account.access_mode_set'
            AND resource_id = ${id}
        `) as { severity: string; attributes: { accessMode: string } }[];

      expect((await setMode(id, "tenant_wide", reader.token)).status).toBe(403);
      expect(await audits()).toHaveLength(0);

      const put = () =>
        call(putAccessMode, {
          method: "PUT",
          path: `${BASE}/accounts/${id}/access-mode`,
          params: { id },
          idempotencyKey: "mc-mode-key-1",
          body: { mode: "tenant_wide" }
        });
      const first = await put();
      const replay = await put();

      expect(first.status).toBe(200);
      expect(replay.status).toBe(200);
      expect(await audits()).toEqual([
        { severity: "warning", attributes: { accessMode: "tenant_wide" } }
      ]);

      // The same mode under a fresh key changes nothing and audits nothing.
      expect((await setMode(id, "tenant_wide")).status).toBe(200);
      expect(await audits()).toHaveLength(1);
      expect((await setMode(id, "everyone")).status).toBe(400);
    });

    test("#1215 audit M1: an administrator confined to office A cannot open office B's account to the whole tenant: the same 404 as an unknown or foreign id, the mode is untouched, nothing is audited", async () => {
      if (!handlerReady) return;

      const sql = admin();
      const offices = (await sql`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${env.tenantId}, 'mc-sa', 'Office mc-sa'),
               (${env.tenantId}, 'mc-sb', 'Office mc-sb')
        RETURNING id, office_code
      `) as { id: string; office_code: string }[];
      const officeA = offices.find((o) => o.office_code === "mc-sa")!.id;
      const officeB = offices.find((o) => o.office_code === "mc-sb")!.id;
      // An administrator by permission (tenant-wide `assignments.assign`), but
      // confined to one office by an active business-scope assignment.
      const confined = await seedUser(env.tenantId, "mc-confined", [
        "channel_accounts.assignments.assign",
        "channel_accounts.accounts.read"
      ]);

      await sql`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id)
        VALUES (${env.tenantId}, ${confined.tenantUserId}, 'office', ${officeA},
                ${env.ownerTenantUserId})
      `;

      async function scopedAccount(externalId: string, officeId: string) {
        const rows = (await sql`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, business_scope_type, business_scope_id, access_mode)
          VALUES (${env.tenantId}, 'starsender', 'device', ${externalId},
                  ${externalId}, 'device_key', 'office', ${officeId},
                  'assigned')
          RETURNING id
        `) as { id: string }[];

        await sql`
          INSERT INTO awcms_channel_account_assignments
            (tenant_id, account_id, tenant_user_id, kind)
          VALUES (${env.tenantId}, ${rows[0]!.id}, ${env.ownerTenantUserId},
                  'owner')
        `;

        return rows[0]!.id;
      }

      const modeOf = async (id: string) =>
        (
          (await sql`SELECT access_mode FROM awcms_channel_accounts WHERE id = ${id}`) as {
            access_mode: string;
          }[]
        )[0]!.access_mode;
      const audits = async (id: string) =>
        (
          (await sql`
            SELECT 1 FROM awcms_audit_events
            WHERE action = 'channel_accounts.account.access_mode_set'
              AND resource_id = ${id}
          `) as unknown[]
        ).length;
      const inB = await scopedAccount("mc-scope-b", officeB);
      const inA = await scopedAccount("mc-scope-a", officeA);
      const tenant2 = crypto.randomUUID();

      await sql`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant2}, 'ca-mc-scope', 'CA MC Scope')
      `;

      const foreign = await seedUser(tenant2, "mc-foreign", ALL_PERMISSIONS);
      const refused = await setMode(inB, "tenant_wide", confined.token);
      const unknown = await setMode(
        crypto.randomUUID(),
        "tenant_wide",
        confined.token
      );

      const foreignTenant = await call(putAccessMode, {
        method: "PUT",
        path: `${BASE}/accounts/${inB}/access-mode`,
        params: { id: inB },
        token: foreign.token,
        tenantId: tenant2,
        body: { mode: "tenant_wide" }
      });

      expect(refused.status).toBe(404);
      expect(refused.body).toEqual(unknown.body);
      expect(foreignTenant.status).toBe(404);
      expect(foreignTenant.body).toEqual(unknown.body);
      expect(await modeOf(inB)).toBe("assigned");
      expect(await audits(inB)).toBe(0);

      // The same person, same permission, on an account of their OWN office:
      // allowed. So the 404 above is the scope gate and nothing else.
      expect((await setMode(inA, "tenant_wide", confined.token)).status).toBe(
        200
      );
      expect(await modeOf(inA)).toBe("tenant_wide");

      // An administrator who holds office B's scope can (no break-glass around
      // the scope: the administrator is no exception).
      const holderB = await seedUser(env.tenantId, "mc-holder-b", [
        "channel_accounts.assignments.assign"
      ]);

      await sql`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id)
        VALUES (${env.tenantId}, ${holderB.tenantUserId}, 'office', ${officeB},
                ${env.ownerTenantUserId})
      `;

      expect((await setMode(inB, "tenant_wide", holderB.token)).status).toBe(
        200
      );
      expect(await modeOf(inB)).toBe("tenant_wide");
    });

    test("#1215 audit L1: an erasure racing a mode switch or an unassignment waits for it, so an orphaned `assigned` account always leaves its audit row", async () => {
      if (!handlerReady) return;

      const sql = admin();
      const { unassignAccount } =
        await import("../../src/modules/channel-accounts/application/account-directory");
      const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

      // (1) tenant_wide + one owner. A switches the account to `assigned`
      // (the guard counted the owner); while A is still open, an erasure
      // deletes that owner without any account lock.
      const a = await closed("mc-race-a");
      const [ownerA] = await assignments(a);

      await sql`UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide' WHERE id = ${a}`;

      let switched!: () => void;
      const switchedSignal = new Promise<void>((r) => (switched = r));
      const switchTx = sql.begin(async (tx) => {
        await tx`UPDATE awcms_channel_accounts SET access_mode = 'assigned' WHERE id = ${a}`;
        switched();
        await settle(700);
      });

      await switchedSignal;

      const erase = sql`DELETE FROM awcms_channel_account_assignments WHERE id = ${ownerA!.id}`;

      await Promise.all([switchTx, erase]);

      // Whatever the interleaving, the invariant holds: an `assigned` account
      // with no owner has its trace.
      const modeA = (
        (await sql`SELECT access_mode FROM awcms_channel_accounts WHERE id = ${a}`) as {
          access_mode: string;
        }[]
      )[0]!.access_mode;

      expect(modeA).toBe("assigned");
      expect(await orphanAudits(a)).toBe(1);

      // (2) `assigned` + owners X and Y. The API unassigns Y (it counted X);
      // while it is open, an erasure deletes X.
      const b = await closed("mc-race-b");
      const second = await seedUser(env.tenantId, "mc-race-y", []);

      expect((await assignRoute(b, second.tenantUserId, "owner")).status).toBe(
        200
      );

      const rows = await assignments(b);
      const y = rows.find((r) => r.tenantUserId === second.tenantUserId)!;
      const x = rows.find((r) => r.tenantUserId !== second.tenantUserId)!;
      let unassigned!: () => void;
      const unassignedSignal = new Promise<void>((r) => (unassigned = r));
      const unassignTx = sql.begin(async (tx) => {
        expect(await unassignAccount(tx, env.tenantId, b, y.id)).toBe(
          "removed"
        );
        unassigned();
        await settle(700);
      });

      await unassignedSignal;

      const eraseX = sql`DELETE FROM awcms_channel_account_assignments WHERE id = ${x.id}`;

      await Promise.all([unassignTx, eraseX]);

      expect(
        (
          (await sql`SELECT 1 FROM awcms_channel_account_assignments WHERE account_id = ${b} AND kind = 'owner'`) as unknown[]
        ).length
      ).toBe(0);
      expect(await orphanAudits(b)).toBe(1);
    }, 30000);

    test("the database refuses what the application would: demoting the last owner, an unowned switch to assigned, and a business-scope rewrite", async () => {
      if (!handlerReady) return;

      const sql = admin();
      const office = (
        (await sql`
          INSERT INTO awcms_offices (tenant_id, office_code, office_name)
          VALUES (${env.tenantId}, 'mc-guard', 'Office mc-guard')
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;
      const id = await closed("mc-db");

      const demote = await refusedBy(
        sql`UPDATE awcms_channel_account_assignments SET kind = 'viewer' WHERE account_id = ${id}`
      );

      expect(demote?.errno).toBe("23514");
      expect(demote?.message).toContain("last owner");

      const move = await refusedBy(
        sql`UPDATE awcms_channel_account_assignments SET account_id = ${crypto.randomUUID()} WHERE account_id = ${id}`
      );

      expect(move).not.toBeNull();

      const scope = await refusedBy(
        sql`UPDATE awcms_channel_accounts SET business_scope_type = 'office', business_scope_id = ${office} WHERE id = ${id}`
      );

      expect(scope?.errno).toBe("23514");
      expect(scope?.message).toContain("business scope is immutable");

      await sql`UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide' WHERE id = ${id}`;
      await sql`DELETE FROM awcms_channel_account_assignments WHERE account_id = ${id}`;

      const unowned = await refusedBy(
        sql`UPDATE awcms_channel_accounts SET access_mode = 'assigned' WHERE id = ${id}`
      );

      expect(unowned?.errno).toBe("23514");
      expect(unowned?.message).toContain("has an owner");

      const garbage = await refusedBy(
        sql`UPDATE awcms_channel_accounts SET access_mode = 'open' WHERE id = ${id}`
      );

      expect(garbage?.errno).toBe("23514");
    });

    test("deleting the last owner (what an erasure does) always completes and leaves one warning audit row; deleting a non-last owner or a tenant_wide owner leaves none", async () => {
      if (!handlerReady) return;

      const sql = admin();
      const second = await seedUser(env.tenantId, "mc-er", []);
      const id = await closed("mc-erase");

      expect((await assignRoute(id, second.tenantUserId, "owner")).status).toBe(
        200
      );

      // Not the last owner: no trace.
      await sql`DELETE FROM awcms_channel_account_assignments WHERE account_id = ${id} AND tenant_user_id = ${second.tenantUserId}`;
      expect(await orphanAudits(id)).toBe(0);

      // The last one goes (an erasure cannot be refused): one audit row, no person in it.
      await sql`DELETE FROM awcms_channel_account_assignments WHERE account_id = ${id}`;
      expect(await orphanAudits(id)).toBe(1);

      const row = (await sql`
        SELECT severity, attributes::text AS attributes FROM awcms_audit_events
        WHERE action = 'channel_accounts.account.owner_orphaned' AND resource_id = ${id}
      `) as { severity: string; attributes: string }[];

      expect(row[0]!.severity).toBe("warning");
      expect(JSON.parse(row[0]!.attributes)).toEqual({ accountId: id });

      // tenant_wide has no owner rule: nothing to report.
      const wide = (await register("mc-erase-wide")).body.data!.id;

      await sql`DELETE FROM awcms_channel_account_assignments WHERE account_id = ${wide}`;
      expect(await orphanAudits(wide)).toBe(0);
    });
  });
  describe("an external id is claimed by verification (Issue #1215, ADR-0170)", () => {
    const BOT_BODY = (externalId: string) => ({
      provider: "telegram",
      accountKind: "bot",
      authMode: "bot_token",
      externalId,
      displayName: `Bot ${externalId}`
    });

    async function tenantWithAdmin(code: string) {
      const tenantId = crypto.randomUUID();

      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenantId}, ${code}, ${code})
      `;

      const user = await seedUser(tenantId, `adm-${code}`, ALL_PERMISSIONS);

      return { tenantId, ...user };
    }

    const bot = (
      holder: { tenantId: string; token: string },
      externalId: string
    ) =>
      register(externalId, holder.token, BOT_BODY(externalId), holder.tenantId);

    /** What a connector's `ok` report does, as the runtime role in the account's tenant. */
    const verify = (tenantId: string, accountId: string) =>
      withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
        recordAccountHealth(tx, tenantId, accountId, {
          state: "ok",
          reasonCode: null
        })
      );

    const statusOf = async (accountId: string) =>
      (
        (await admin()`
          SELECT status, status_reason, claim_basis, deleted_at
          FROM awcms_channel_accounts WHERE id = ${accountId}
        `) as {
          status: string;
          status_reason: string | null;
          claim_basis: string;
          deleted_at: Date | null;
        }[]
      )[0]!;

    test("a pending registration of a verifiable id holds nothing: two tenants register it, the first to verify wins, the other is told what a refused registration says", async () => {
      if (!handlerReady) return;

      const one = await tenantWithAdmin("claim-one");
      const two = await tenantWithAdmin("claim-two");
      const first = await bot(one, "7000000001");
      const second = await bot(two, "7000000001");

      // No oracle at registration: both are accepted.
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect((await statusOf(first.body.data!.id)).claim_basis).toBe(
        "verification"
      );

      const won = await verify(one.tenantId, first.body.data!.id);
      const lost = await verify(two.tenantId, second.body.data!.id);

      expect(won).toEqual({ recorded: true });
      expect(lost).toEqual({ recorded: true, claim: "lost" });
      expect((await statusOf(first.body.data!.id)).status).toBe("connected");

      const loser = await statusOf(second.body.data!.id);

      expect(loser.status).toBe("pending");
      expect(loser.status_reason).toBeNull();

      const health = (await admin()`
        SELECT state, reason_code FROM awcms_channel_account_health
        WHERE account_id = ${second.body.data!.id}
      `) as { state: string; reason_code: string }[];

      expect(health).toEqual([
        { state: "failing", reason_code: "ACCOUNT_ALREADY_REGISTERED" }
      ]);

      // A THIRD registration of the same id after it is held: still accepted
      // (pending holds nothing), still no way to tell who verified.
      const three = await tenantWithAdmin("claim-three");

      expect((await bot(three, "7000000001")).status).toBe(201);

      // The same tenant registering it twice is the ordinary duplicate.
      const again = await bot(one, "7000000001");

      expect(again.status).toBe(409);
      expect(again.body.error?.code).toBe("ACCOUNT_ALREADY_REGISTERED");
    });

    test("racing verifications of one id have exactly one winner and the rest lose cleanly", async () => {
      if (!handlerReady) return;

      for (let round = 0; round < 3; round += 1) {
        const tenants = [];

        for (let n = 0; n < 4; n += 1) {
          tenants.push(await tenantWithAdmin(`race-${round}-${n}`));
        }

        const accounts: string[] = [];

        for (const tenant of tenants) {
          accounts.push((await bot(tenant, `71000000${round}`)).body.data!.id);
        }

        const results = await Promise.all(
          tenants.map((tenant, n) => verify(tenant.tenantId, accounts[n]!))
        );

        expect(
          results.filter((result) => result.claim === undefined)
        ).toHaveLength(1);
        expect(
          results.filter((result) => result.claim === "lost")
        ).toHaveLength(3);

        const statuses = await Promise.all(accounts.map(statusOf));

        expect(
          statuses.filter((row) => row.status === "connected")
        ).toHaveLength(1);
        expect(statuses.filter((row) => row.status === "pending")).toHaveLength(
          3
        );
      }
    });

    test("a provider nothing can verify keeps the claim from registration (the second tenant is refused at once), and the basis cannot be rewritten", async () => {
      if (!handlerReady) return;

      const one = await tenantWithAdmin("claim-sq-one");
      const two = await tenantWithAdmin("claim-sq-two");
      const first = await register("squat-id", one.token, {}, one.tenantId);
      const second = await register("squat-id", two.token, {}, two.tenantId);

      expect(first.status).toBe(201);
      expect(second.status).toBe(409);
      expect((await statusOf(first.body.data!.id)).claim_basis).toBe(
        "registration"
      );

      // Immutable for the runtime role (RLS bound), which is the one that
      // could try it.
      const runtime = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        one.tenantId,
        async (tx) => {
          try {
            await tx.savepoint(async (sp) => {
              await sp`
                UPDATE awcms_channel_accounts SET claim_basis = 'verification'
                WHERE id = ${first.body.data!.id}
              `;
            });

            return "accepted";
          } catch (error) {
            return String((error as { errno?: unknown }).errno);
          }
        }
      );

      expect(runtime).toBe("23514");
    });

    test("a verified claim is released when its holder is disconnected: the other tenant can then verify", async () => {
      if (!handlerReady) return;

      const one = await tenantWithAdmin("claim-rel-one");
      const two = await tenantWithAdmin("claim-rel-two");
      const first = (await bot(one, "7200000001")).body.data!.id;
      const second = (await bot(two, "7200000001")).body.data!.id;

      await verify(one.tenantId, first);
      expect((await verify(two.tenantId, second)).claim).toBe("lost");

      const disconnected = await call(disconnectAccount, {
        method: "POST",
        path: `${BASE}/accounts/${first}/disconnect`,
        params: { id: first },
        token: one.token,
        tenantId: one.tenantId
      });

      expect(disconnected.status).toBe(200);
      expect((await verify(two.tenantId, second)).claim).toBeUndefined();
      expect((await statusOf(second)).status).toBe("connected");
    });

    test("the global claim index and the per-tenant index are the reviewed ones", async () => {
      if (!handlerReady) return;

      const rows = (await admin()`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'awcms_channel_accounts'
          AND indexname IN ('awcms_channel_accounts_live_external_key',
                            'awcms_channel_accounts_tenant_external_key')
        ORDER BY indexname
      `) as { indexname: string; indexdef: string }[];

      expect(rows).toHaveLength(2);
      expect(rows[0]!.indexdef).toContain("UNIQUE");
      expect(rows[0]!.indexdef).toContain(
        "(provider, account_kind, external_id)"
      );
      expect(rows[0]!.indexdef).toContain("claim_basis");
      expect(rows[0]!.indexdef).toContain("'connected'");
      expect(rows[1]!.indexdef).toContain(
        "(tenant_id, provider, account_kind, external_id)"
      );
    });
  });

  describe("platform release of a contested claim (Issue #1215, ADR-0170 option C)", () => {
    const releaseBody = (externalId: string) => ({
      provider: "starsender",
      accountKind: "device",
      externalId,
      reasonCode: "ownership_dispute_resolved",
      ticketRef: "TKT-1215",
      reason: "verified out of band: SECRET-FREE-TEXT basis"
    });

    // The platform operator: an ENROLLED MFA factor is required by the permission
    // (audit L3), and a fresh step-up by the route.
    let operator: { token: string; tenantUserId: string };

    beforeEach(async () => {
      if (!handlerReady) return;

      operator = await seedUser(
        env.tenantId,
        "op-claims",
        ["channel_accounts.account_claims.revoke"],
        { enrolled: true, steppedUp: true }
      );
    });

    const release = (
      body: unknown,
      options: {
        token?: string | null;
        key?: string | null;
        tenantId?: string;
      } = {}
    ) =>
      call<{
        released: boolean;
        holderTenantId: string;
        accountId: string;
      }>(releaseClaimRoute, {
        method: "POST",
        path: `${BASE}/claims/release`,
        token: options.token === undefined ? operator.token : options.token,
        idempotencyKey: options.key,
        tenantId: options.tenantId,
        body
      });

    async function plainTenant(code: string, enrolled = false) {
      const tenantId = crypto.randomUUID();

      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenantId}, ${code}, ${code})
      `;

      const user = await seedUser(tenantId, `adm-${code}`, ALL_PERMISSIONS, {
        enrolled,
        steppedUp: enrolled
      });

      return { tenantId, ...user };
    }

    /** A tenant that registered `externalId` and stored a credential for it. */
    async function holderTenant(code: string, externalId: string) {
      const tenant = await plainTenant(code);
      const created = await register(
        externalId,
        tenant.token,
        {},
        tenant.tenantId
      );

      expect(created.status).toBe(201);

      const accountId = created.body.data!.id;
      const ring = resolveChannelSecretsRing({
        CHANNEL_SECRETS_ENCRYPTION_KEYS: RING
      } as unknown as NodeJS.ProcessEnv);

      if (!ring.ok) throw new Error(ring.reason);

      const written = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        tenant.tenantId,
        (tx) =>
          writeAccountCredential(
            tx,
            createKeyRingSecretStore(() => ring),
            tenant.tenantId,
            tenant.tenantUserId,
            accountId,
            CANARY
          )
      );

      expect(written.outcome).toBe("written");

      return { ...tenant, accountId };
    }

    test("the platform operator releases a squatted claim: the holder account ends, its credential is erased, both trails are written, and the real owner can register", async () => {
      if (!handlerReady) return;

      const squat = await holderTenant("rel-squat", "squat-dev-1");
      const real = await plainTenant("rel-real");

      // The real owner is refused while the squat holds the id.
      expect(
        (await register("squat-dev-1", real.token, {}, real.tenantId)).status
      ).toBe(409);

      const key = nextKey();
      const done = await release(releaseBody("squat-dev-1"), { key });

      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({
        released: true,
        holderTenantId: squat.tenantId,
        accountId: squat.accountId
      });

      const row = (await admin()`
        SELECT status, status_reason, deleted_at, secret_id
        FROM awcms_channel_accounts WHERE id = ${squat.accountId}
      `) as {
        status: string;
        status_reason: string;
        deleted_at: Date | null;
        secret_id: string | null;
      }[];

      expect(row[0]!.status).toBe("deleted");
      expect(row[0]!.status_reason).toBe("CLAIM_RELEASED_BY_PLATFORM");
      expect(row[0]!.deleted_at).not.toBeNull();
      expect(row[0]!.secret_id).toBeNull();
      expect(
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_channel_secrets
            WHERE tenant_id = ${squat.tenantId}
          `) as { n: number }[]
        )[0]!.n
      ).toBe(0);

      // Audit: the operator's own trail (critical, with the person) and the
      // holder's trail (warning, WITHOUT the person, naming the platform).
      const trails = (await admin()`
        SELECT tenant_id, action, severity, actor_tenant_user_id,
               actor_tenant_id, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE action IN ('channel_accounts.claim.release',
                         'channel_accounts.account.claim_released')
        ORDER BY action
      `) as {
        tenant_id: string;
        action: string;
        severity: string;
        actor_tenant_user_id: string | null;
        actor_tenant_id: string | null;
        attributes: string;
      }[];

      expect(trails).toHaveLength(2);

      const holderTrail = trails.find(
        (trail) => trail.action === "channel_accounts.account.claim_released"
      )!;
      const platformTrail = trails.find(
        (trail) => trail.action === "channel_accounts.claim.release"
      )!;

      expect(holderTrail.tenant_id).toBe(squat.tenantId);
      expect(holderTrail.severity).toBe("warning");
      expect(holderTrail.actor_tenant_user_id).toBeNull();
      expect(holderTrail.actor_tenant_id).toBe(env.tenantId);
      expect(platformTrail.tenant_id).toBe(env.tenantId);
      expect(platformTrail.severity).toBe("critical");
      expect(platformTrail.actor_tenant_user_id).toBe(operator.tenantUserId);

      for (const trail of trails) {
        expect(trail.attributes).not.toContain("squat-dev-1");
        expect(trail.attributes).not.toContain(CANARY);
        expect(trail.attributes).toContain("TKT-1215");
        expect(trail.attributes).toContain("ownership_dispute_resolved");
      }

      // M2: the free text is the OPERATOR's trail only; the holder, the opposing
      // party, sees the closed code and the ticket reference.
      expect(holderTrail.attributes).not.toContain("SECRET-FREE-TEXT");
      expect(platformTrail.attributes).toContain("SECRET-FREE-TEXT");

      // The real owner can now register the id, and the second call with the
      // same key replays without a second release or a second audit row.
      expect(
        (await register("squat-dev-1", real.token, {}, real.tenantId)).status
      ).toBe(201);

      const replay = await release(releaseBody("squat-dev-1"), { key });

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(done.body);
      expect(
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_audit_events
            WHERE action = 'channel_accounts.claim.release'
          `) as { n: number }[]
        )[0]!.n
      ).toBe(1);

      // The same key with a different request is a conflict.
      expect((await release(releaseBody("squat-dev-2"), { key })).status).toBe(
        409
      );

      // Nothing the response, the audit or the idempotency store holds is the
      // canary.
      expect(await everythingPersisted()).not.toContain(CANARY);
    });

    test("a tenant cannot call it, even one holding the permission row: the answer is the uniform authorization refusal and nothing is released", async () => {
      if (!handlerReady) return;

      const squat = await holderTenant("rel-deny-squat", "deny-dev-1");
      // Enrolled and stepped up, so it is the PLATFORM gate that refuses.
      const other = await plainTenant("rel-deny-other", true);
      const nobody = await seedUser(other.tenantId, "nobody", []);
      // `other.token` holds EVERY channel_accounts permission, the platform one
      // included (the fixture seeds the row), in a tenant that is not the
      // platform tenant.
      const withRow = await release(releaseBody("deny-dev-1"), {
        token: other.token,
        tenantId: other.tenantId
      });
      const without = await release(releaseBody("deny-dev-1"), {
        token: nobody.token,
        tenantId: other.tenantId
      });
      const unknown = await release(releaseBody("not-held-anywhere"), {
        token: other.token,
        tenantId: other.tenantId
      });

      for (const response of [withRow, without, unknown]) {
        expect(response.status).toBe(403);
      }

      expect(withRow.body.error?.code).toBe(without.body.error?.code);
      expect(unknown.body).toEqual(withRow.body);
      expect(
        (await release(releaseBody("deny-dev-1"), { token: null })).status
      ).toBe(401);

      const row = (await admin()`
        SELECT status FROM awcms_channel_accounts WHERE id = ${squat.accountId}
      `) as { status: string }[];

      expect(row[0]!.status).toBe("pending");
    });

    test("a platform operator with an MFA factor needs a fresh step-up; the reason, the key and the body are required", async () => {
      if (!handlerReady) return;

      await holderTenant("rel-step-squat", "step-dev-1");

      const stale = await seedUser(
        env.tenantId,
        "op-stale",
        ["channel_accounts.account_claims.revoke"],
        { enrolled: true, steppedUp: false }
      );
      const fresh = await seedUser(
        env.tenantId,
        "op-fresh",
        ["channel_accounts.account_claims.revoke"],
        { enrolled: true, steppedUp: true }
      );
      const refused = await release(releaseBody("step-dev-1"), {
        token: stale.token
      });

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("STEP_UP_REQUIRED");

      for (const bad of [
        { provider: "starsender", externalId: "step-dev-1" },
        { ...releaseBody("step-dev-1"), reason: "short" },
        { ...releaseBody("step-dev-1"), extra: true },
        { ...releaseBody("step-dev-1"), provider: "Not-Snake" },
        // audit H1: the kind is part of the claim key and required
        {
          provider: "starsender",
          externalId: "step-dev-1",
          reasonCode: "ownership_dispute_resolved",
          reason: "verified out of band basis"
        },
        { ...releaseBody("step-dev-1"), reasonCode: "because" },
        { ...releaseBody("step-dev-1"), ticketRef: "has space!" },
        // audit L-a: the ticket reference reaches the holder's trail, so a phone
        // number or an email-shaped token must not fit it
        { ...releaseBody("step-dev-1"), ticketRef: "081234567890" },
        { ...releaseBody("step-dev-1"), ticketRef: "budi_example_com" },
        { ...releaseBody("step-dev-1"), ticketRef: "tkt-1215" },
        { ...releaseBody("step-dev-1"), ticketRef: "TKT-1215-2" },
        // audit M2: free text may not carry an email address or a phone number
        {
          ...releaseBody("step-dev-1"),
          reason: "claimant is someone@example.org per our call"
        },
        {
          ...releaseBody("step-dev-1"),
          reason: "claimant phoned from +62 812 3456 7890 yesterday"
        }
      ]) {
        expect((await release(bad, { token: fresh.token })).status).toBe(400);
      }

      expect(
        (
          await release(releaseBody("step-dev-1"), {
            token: fresh.token,
            key: null
          })
        ).status
      ).toBe(400);
      expect(
        (await release(releaseBody("step-dev-1"), { token: fresh.token }))
          .status
      ).toBe(200);
    });

    test("L3: an operator with NO active MFA factor is refused at the chokepoint, even holding the platform permission", async () => {
      if (!handlerReady) return;

      await holderTenant("rel-nomfa-squat", "nomfa-dev-1");

      const bare = await seedUser(env.tenantId, "op-nomfa", [
        "channel_accounts.account_claims.revoke"
      ]);
      const refused = await release(releaseBody("nomfa-dev-1"), {
        token: bare.token
      });

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
      expect(
        (
          (await admin()`
            SELECT status FROM awcms_channel_accounts WHERE external_id = 'nomfa-dev-1'
          `) as { status: string }[]
        )[0]!.status
      ).toBe("pending");

      // The permission alone is not enough either: without it, the enrolled
      // operator is refused too (default-deny).
      const noPermission = await seedUser(env.tenantId, "op-noperm", [], {
        enrolled: true,
        steppedUp: true
      });

      expect(
        (
          await release(releaseBody("nomfa-dev-1"), {
            token: noPermission.token
          })
        ).status
      ).toBe(403);
    });

    test("an external id must have the shape of its kind (audit H1): the refusal is the same for a held and a free id", async () => {
      if (!handlerReady) return;

      const holder = await plainTenant("rel-shape");
      // Issue #1157: a Telegram channel is the child of a bot of its tenant.
      const parentBot = await register(
        "7000000770",
        holder.token,
        {
          provider: "telegram",
          accountKind: "bot",
          authMode: "bot_token"
        },
        holder.tenantId
      );

      expect(parentBot.status).toBe(201);

      // Issue #1712: a channel is registered only under a bot a person
      // authorised to publish (a connected bot; the connector connects it).
      await admin()`
        UPDATE awcms_channel_accounts SET status = 'connected'
        WHERE id = ${parentBot.body.data!.id}
      `;
      await admin()`
        UPDATE awcms_channel_accounts
        SET publish_authorized = true, publish_authorized_at = now()
        WHERE id = ${parentBot.body.data!.id}
      `;

      const bot = (id: string) =>
        register(
          id,
          holder.token,
          {
            provider: "telegram",
            accountKind: "channel",
            authMode: "bot_token",
            parentAccountId: parentBot.body.data!.id
          },
          holder.tenantId
        );
      const bare = await bot("7000000777");
      const channel = await bot("-1007000000777");

      expect(bare.status).toBe(422);
      expect(bare.body.error?.code).toBe("EXTERNAL_ID_INVALID");
      expect(channel.status).toBe(201);
    });

    test("an id nobody holds is 404, and a holder with a child that holds a claim is refused until that child is released", async () => {
      if (!handlerReady) return;

      expect((await release(releaseBody("held-by-nobody"))).status).toBe(404);

      const tenantId = crypto.randomUUID();

      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenantId}, 'rel-kids', 'rel-kids')
      `;

      const waba = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name, auth_mode)
        VALUES (${tenantId}, 'whatsapp_cloud', 'waba', '5550000001', 'waba', 'api_token')
        RETURNING id
      `) as { id: string }[];

      await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, parent_account_id)
        VALUES (${tenantId}, 'whatsapp_cloud', 'waba_phone_number',
                '9990000000001', 'number', 'api_token', ${waba[0]!.id})
      `;

      const body = (externalId: string, accountKind: string) => ({
        provider: "whatsapp_cloud",
        accountKind,
        externalId,
        reasonCode: "ownership_dispute_resolved",
        reason: "verified out of band (ticket 1215)"
      });
      const blocked = await release(body("5550000001", "waba"));

      expect(blocked.status).toBe(409);
      expect(blocked.body.error?.code).toBe("HAS_CHILD_ACCOUNTS");
      expect(
        (await release(body("9990000000001", "waba_phone_number"))).status
      ).toBe(200);
      expect((await release(body("5550000001", "waba"))).status).toBe(200);
    });

    test("a pending claim that holds nothing (verification basis) is not releasable: there is no claim to release", async () => {
      if (!handlerReady) return;

      const holder = await plainTenant("rel-nothing");

      await register(
        "7300000001",
        holder.token,
        { provider: "telegram", accountKind: "bot", authMode: "bot_token" },
        holder.tenantId
      );

      expect(
        (
          await release({
            provider: "telegram",
            accountKind: "bot",
            externalId: "7300000001",
            reasonCode: "ownership_dispute_resolved",
            reason: "verified out of band (ticket 1215)"
          })
        ).status
      ).toBe(404);
    });
  });
});
