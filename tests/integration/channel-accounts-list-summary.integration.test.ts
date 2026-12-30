/**
 * The list screen's read model and the registration form's offers, against a
 * real PostgreSQL and the real `loadAdminScreen` chokepoint (Issue #1154,
 * ADR-0148 UP-08):
 *
 *   * `listAccountSummaries` answers health and the usable-capability count for
 *     a whole page in a FIXED number of statements (no N+1), and its verdict is
 *     the detail screen's own (`listAccountCapabilities`, `fetchAccountHealth`);
 *   * an account no connector has reported on has NO health (never "healthy"),
 *     and a capability stops counting the moment its account or connection
 *     stops being usable;
 *   * `listParentCandidates` offers exactly the parents the endpoint would
 *     accept at the assignment level (it equals `isAccountVisibleTo(...,
 *     "operator")` for every combination), never a revoked or deleted account,
 *     never a Telegram bot nobody authorised to publish, never a kind that is
 *     not a parent, and never a scope the caller does not cover;
 *   * `loadRegistrationScopeOptions` offers active offices, and a scope-confined
 *     caller only the ones they cover.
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
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import {
  fetchAccountHealth,
  isAccountVisibleTo,
  listAccounts
} from "../../src/modules/channel-accounts/application/account-directory";
import { listAccountSummaries } from "../../src/modules/channel-accounts/application/account-summary";
import { listAccountCapabilities } from "../../src/modules/channel-accounts/application/capability-directory";
import {
  authorizeRequestedScope,
  canSeeAllAccounts,
  scopeCoveredFor
} from "../../src/modules/channel-accounts/application/channel-accounts-route-support";
import { listConnections } from "../../src/modules/channel-accounts/application/connection-directory";
import {
  listParentCandidates,
  loadConnectionSubjects,
  loadRegistrationScopeOptions
} from "../../src/modules/channel-accounts/application/registration-screen";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 11 + 9) % 251)
).toString("base64")}`;

/** Stored where a login credential would be: not a hash anything verifies, so the fixture person can never log in. */
const UNUSABLE_LOGIN_MARKER = "fixture-no-login";

const READ = "channel_accounts.accounts.read";

type Env = {
  tenantId: string;
  ownerSessionHash: string;
  ownerTenantUserId: string;
};

let env: Env;
let userCounter = 0;
let accountCounter = 0;
let handlerReady = false;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
/** The runtime role the product connects as: RLS applies to it (the admin login would bypass it). */
const APP_PASSWORD = "t1154-list-summary-fixture-password";
let appSql: Bun.SQL | undefined;
const asAppSql = () => appSql!;

async function bootstrap(): Promise<Env> {
  const loginIdentifier = "scr-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Screen Co",
      tenantCode: "scr-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  const owner = (await admin()`
    SELECT tu.id, tu.identity_id
    FROM awcms_tenant_users tu
    WHERE tu.tenant_id = ${tenantId} LIMIT 1
  `) as { id: string; identity_id: string }[];

  return {
    tenantId,
    ownerSessionHash: await insertSession(tenantId, owner[0]!.identity_id),
    ownerTenantUserId: owner[0]!.id
  };
}

/**
 * Opens a live session for an identity and returns ONLY its stored hash, which
 * is all the screen under test needs (`ssr.tokenHash`). The opaque value that
 * hashes to it is generated, used and dropped in here: it is never returned, so
 * nothing a fixture hands back can flow into the hash function.
 */
async function insertSession(
  tenantId: string,
  identityId: string
): Promise<string> {
  const opaque = generateSessionToken();
  const stored = hashSessionToken(opaque);

  await admin()`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenantId}, ${identityId}, ${stored},
            now() + interval '8 hours', 'aal1', now())
  `;

  return stored;
}

/** A person with exactly `permissionKeys` and, optionally, an enrolled TOTP factor. */
async function seedUser(
  tenantId: string,
  label: string,
  permissionKeys: readonly string[],
  options: { enrolled?: boolean } = {}
): Promise<{ sessionHash: string; tenantUserId: string }> {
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
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, ${UNUSABLE_LOGIN_MARKER})
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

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

  const sessionHash = await insertSession(tenantId, identity[0]!.id);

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

    if (!permission[0])
      throw new Error(`fixture: ${key} is not in the catalogue`);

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
      reason: "screen access fixture"
    })
  );

  return { sessionHash, tenantUserId: tenantUser[0]!.id };
}

async function seedOffice(code: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${env.tenantId}, ${code}, ${`Office ${code}`})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function holdScope(tenantUserId: string, officeId: string) {
  await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id, granted_by_tenant_user_id)
    VALUES (${env.tenantId}, ${tenantUserId}, 'office', ${officeId},
            ${env.ownerTenantUserId})
  `;
}

const CONNECT = "channel_accounts.accounts.create";

type AccountSeed = {
  provider: string;
  kind: string;
  auth: string;
  status?: string;
  officeId?: string;
  accessMode?: "assigned" | "tenant_wide";
  publishAuthorized?: boolean;
  connectionId?: string;
  deleted?: boolean;
};

async function seedAccount(seed: AccountSeed): Promise<string> {
  accountCounter += 1;
  const status = seed.deleted ? "deleted" : (seed.status ?? "pending");
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, business_scope_type, business_scope_id, access_mode,
       publish_authorized, publish_authorized_at, connection_id, deleted_at)
    VALUES (${env.tenantId}, ${seed.provider}, ${seed.kind},
            ${`ID-${accountCounter}`}, ${`Account ${accountCounter}`},
            ${seed.auth}, ${status},
            ${seed.officeId ? "office" : null}, ${seed.officeId ?? null},
            ${seed.accessMode ?? "tenant_wide"},
            ${seed.publishAuthorized ?? false},
            ${seed.publishAuthorized ? new Date() : null}, ${seed.connectionId ?? null},
            ${seed.deleted ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const seedDevice = (options: Partial<AccountSeed> = {}) =>
  seedAccount({
    provider: "starsender",
    kind: "device",
    auth: "device_key",
    ...options
  });
const seedWaba = (options: Partial<AccountSeed> = {}) =>
  seedAccount({
    provider: "whatsapp_cloud",
    kind: "waba",
    auth: "api_token",
    ...options
  });
const seedBot = (options: Partial<AccountSeed> = {}) =>
  seedAccount({
    provider: "telegram",
    kind: "bot",
    auth: "bot_token",
    ...options
  });

async function assign(accountId: string, tenantUserId: string, kind: string) {
  await admin()`
    INSERT INTO awcms_channel_account_assignments
      (tenant_id, account_id, tenant_user_id, kind, created_by)
    VALUES (${env.tenantId}, ${accountId}, ${tenantUserId}, ${kind},
            ${env.ownerTenantUserId})
  `;
}

async function reportHealth(
  accountId: string,
  state: string,
  tokenExpiresAt: Date | null = null
) {
  await admin()`
    INSERT INTO awcms_channel_account_health
      (tenant_id, account_id, state, token_expires_at)
    VALUES (${env.tenantId}, ${accountId}, ${state}, ${tokenExpiresAt})
  `;
}

async function grant(
  accountId: string,
  capability: string,
  matrixVersion = PROVIDER_MATRIX_VERSION
) {
  await admin()`
    INSERT INTO awcms_channel_account_capabilities
      (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
       matrix_version, verified_at)
    VALUES (${env.tenantId}, ${accountId}, ${capability}, 'granted',
            'app_review_reference', 'REVIEW-1', ${matrixVersion}, now())
  `;
}

/** Runs one transaction the way a page does: the real chokepoint, then a callback over the page's own context. */
async function screenFor<T>(
  sessionHash: string,
  decide: (input: {
    tx: Bun.SQL;
    context: Parameters<typeof scopeCoveredFor>[0];
  }) => Promise<T>
): Promise<T | "denied" | "error"> {
  const tenantId = env.tenantId;
  const outcome = await loadAdminScreen({
    ssr: { tenantId, tokenHash: sessionHash } as unknown as SsrContext,
    sql: asAppSql(),
    workClass: "interactive",
    authorize: {
      moduleKey: "channel_accounts",
      activityCode: "accounts",
      action: "read"
    },
    load: async ({ tx, auth }) =>
      decide({
        tx,
        context: {
          tx,
          tenantId,
          tokenHash: sessionHash,
          auth,
          now: new Date(),
          request: new Request("http://localhost/admin/channel-accounts"),
          clientAddress: "127.0.0.1"
        }
      }),
    onError: () => {}
  });

  return outcome.state === "allowed" ? outcome.data : outcome.state;
}

/** Counts the statements a callback runs on a transaction: the tagged-template calls. */
function counting(tx: Bun.SQL): { tx: Bun.SQL; count: () => number } {
  let statements = 0;
  const proxy = new Proxy(tx, {
    apply(target, thisArg, args) {
      statements += 1;

      return Reflect.apply(target as never, thisArg, args);
    }
  });

  return { tx: proxy, count: () => statements };
}

const READ_GUARD = {
  moduleKey: "channel_accounts",
  activityCode: "accounts",
  action: "read"
} as const;
const CONNECT_GUARD = {
  moduleKey: "channel_accounts",
  activityCode: "accounts",
  action: "create"
} as const;

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "channel-account list read model and registration offers (Issue #1154)",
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

      if (handlerReady) {
        const database = (
          (await admin()`SELECT current_database() AS name`) as {
            name: string;
          }[]
        )[0]!.name;
        const url = new URL(process.env.DATABASE_URL!);

        await admin().unsafe(
          `ALTER ROLE awcms_app LOGIN PASSWORD '${APP_PASSWORD}'`
        );
        url.username = "awcms_app";
        url.password = APP_PASSWORD;
        url.pathname = `/${database}`;
        appSql = new Bun.SQL(url.toString(), { max: 4 });
      }
    });

    afterAll(async () => {
      await appSql?.close({ timeout: 1 });
      appSql = undefined;

      if (handlerReady) {
        await admin().unsafe(`ALTER ROLE awcms_app NOLOGIN PASSWORD NULL`);
      }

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

    const inTenant = <T>(decide: (tx: Bun.SQL) => Promise<T>) =>
      withTenantOrThrow(asAppSql(), env.tenantId, (tx) =>
        decide(tx as unknown as Bun.SQL)
      );

    describe("listAccountSummaries", () => {
      test("equals the detail screen's own verdict, and a connector-less account is NOT healthy", async () => {
        if (!handlerReady) return;

        const connected = await seedBot({ status: "connected" });
        const pending = await seedBot({ status: "pending" });
        const silent = await seedBot({ status: "connected" });

        // A Telegram bot offers reply, dm, inbound and (restricted) broadcast:
        // four (publish is denied for the bot kind).
        await grant(connected, "reply");
        await grant(connected, "dm");
        // Granted, but the account is pending: the verdict is a denial.
        await grant(pending, "reply");
        // Granted against an OLD matrix version: stale, so not usable.
        await grant(silent, "reply", PROVIDER_MATRIX_VERSION + 98);
        await reportHealth(
          connected,
          "degraded",
          new Date("2031-01-02T03:04:05Z")
        );

        await inTenant(async (tx) => {
          const accounts = (await listAccounts(
            tx,
            env.tenantId,
            { tenantUserId: env.ownerTenantUserId, bypass: true },
            { provider: null, status: null, limit: 100, cursor: null }
          )) as {
            ok: true;
            items: {
              id: string;
              provider: string;
              accountKind: string;
              status: string;
              connectionId: string | null;
            }[];
          };
          const summaries = await listAccountSummaries(
            tx,
            env.tenantId,
            accounts.items
          );

          expect(summaries.size).toBe(3);

          for (const account of accounts.items) {
            const summary = summaries.get(account.id)!;
            const detail = (await listAccountCapabilities(
              tx,
              env.tenantId,
              account.id
            ))!;
            const health = await fetchAccountHealth(
              tx,
              env.tenantId,
              account.id
            );

            // The list can never say "usable" where the detail says "denied".
            expect(summary.capabilities.usable).toBe(
              detail.filter((view) => view.effective.allowed).length
            );
            expect(summary.health?.state ?? null).toBe(health?.state ?? null);
            expect(summary.health?.checkedAt ?? null).toBe(
              health?.checkedAt ?? null
            );
            expect(summary.capabilities.offered).toBe(4);
          }

          expect(summaries.get(connected)!.capabilities.usable).toBe(2);
          expect(summaries.get(pending)!.capabilities.usable).toBe(0);
          expect(summaries.get(silent)!.capabilities.usable).toBe(0);
          expect(summaries.get(connected)!.health).toMatchObject({
            state: "degraded",
            tokenExpiresAt: "2031-01-02T03:04:05.000Z"
          });
          // Nothing reported: no health at all, never "ok".
          expect(summaries.get(silent)!.health).toBeNull();
          expect(summaries.get(pending)!.health).toBeNull();
        });
      });

      test("a capability stops counting when its connection is not active", async () => {
        if (!handlerReady) return;

        const connection = (await admin()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${env.tenantId}, 'facebook', 'oauth2', 'expired')
        RETURNING id
      `) as { id: string }[];
        const page = await seedAccount({
          provider: "facebook",
          kind: "page",
          auth: "oauth2",
          status: "connected",
          connectionId: connection[0]!.id
        });

        await grant(page, "publish");

        await inTenant(async (tx) => {
          const detail = (await listAccountCapabilities(
            tx,
            env.tenantId,
            page
          ))!;
          const summary = (
            await listAccountSummaries(tx, env.tenantId, [
              {
                id: page,
                provider: "facebook",
                accountKind: "page",
                status: "connected",
                connectionId: connection[0]!.id
              }
            ])
          ).get(page)!;

          expect(
            detail.find((view) => view.capability === "publish")!.effective
          ).toEqual({ allowed: false, code: "CONNECTION_NOT_ACTIVE" });
          expect(summary.capabilities.usable).toBe(0);

          await admin()`
          UPDATE awcms_channel_provider_connections SET grant_state = 'active'
          WHERE id = ${connection[0]!.id}
        `;
        });

        await inTenant(async (tx) => {
          const summary = (
            await listAccountSummaries(tx, env.tenantId, [
              {
                id: page,
                provider: "facebook",
                accountKind: "page",
                status: "connected",
                connectionId: connection[0]!.id
              }
            ])
          ).get(page)!;

          expect(summary.capabilities.usable).toBe(1);
        });
      });

      test('a connection that cannot be read is NOT an active one (the fallback is "missing")', async () => {
        if (!handlerReady) return;

        const bot = await seedBot({ status: "connected" });

        await grant(bot, "reply");

        await inTenant(async (tx) => {
          const account = (connectionId: string | null) => ({
            id: bot,
            provider: "telegram",
            accountKind: "bot",
            status: "connected",
            connectionId
          });
          const none = (
            await listAccountSummaries(tx, env.tenantId, [account(null)])
          ).get(bot)!;
          // Names a connection no row answers for (deleted, or another
          // tenant's under RLS): the capability must not count as usable.
          const missing = (
            await listAccountSummaries(tx, env.tenantId, [
              account("00000000-0000-4000-8000-0000000000aa")
            ])
          ).get(bot)!;

          expect(none.capabilities.usable).toBe(1);
          expect(missing.capabilities.usable).toBe(0);
        });
      });

      test("the number of statements does not depend on the number of accounts", async () => {
        if (!handlerReady) return;

        const ids: string[] = [];

        for (let index = 0; index < 40; index += 1) {
          const id = await seedBot({ status: "connected" });

          await grant(id, "reply");
          await reportHealth(id, "ok");
          ids.push(id);
        }

        const account = (id: string) => ({
          id,
          provider: "telegram",
          accountKind: "bot",
          status: "connected",
          connectionId: null
        });

        await inTenant(async (tx) => {
          const few = counting(tx);
          const many = counting(tx);

          const small = await listAccountSummaries(
            few.tx,
            env.tenantId,
            ids.slice(0, 2).map(account)
          );
          const large = await listAccountSummaries(
            many.tx,
            env.tenantId,
            ids.map(account)
          );

          expect(small.size).toBe(2);
          expect(large.size).toBe(40);
          // Health + capabilities; no connection read for accounts with none.
          expect(few.count()).toBe(2);
          expect(many.count()).toBe(few.count());
          expect(
            [...large.values()].every(
              (summary) => summary.capabilities.usable === 1
            )
          ).toBe(true);
        });
      });

      test("it refuses an unbounded list instead of building one", async () => {
        if (!handlerReady) return;

        const fake = Array.from({ length: 501 }, (_, index) => ({
          id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          provider: "telegram",
          accountKind: "bot",
          status: "pending",
          connectionId: null
        }));

        await inTenant(async (tx) => {
          await expect(
            listAccountSummaries(tx, env.tenantId, fake)
          ).rejects.toThrow(RangeError);
        });
      });

      test("another tenant's health and capabilities are never read", async () => {
        if (!handlerReady) return;

        const mine = await seedBot({ status: "connected" });
        const other = (await admin()`
        INSERT INTO awcms_tenants (tenant_code, tenant_name)
        VALUES ('other-co', 'Other Co') RETURNING id
      `) as { id: string }[];
        const foreign = (await admin()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
        VALUES (${other[0]!.id}, 'telegram', 'bot', 'FOREIGN-1', 'Foreign', 'bot_token', 'connected')
        RETURNING id
      `) as { id: string }[];

        await admin()`
        INSERT INTO awcms_channel_account_health (tenant_id, account_id, state)
        VALUES (${other[0]!.id}, ${foreign[0]!.id}, 'ok')
      `;

        await inTenant(async (tx) => {
          // Even handed the foreign id, the tenant filter (and RLS) answer nothing.
          const summaries = await listAccountSummaries(tx, env.tenantId, [
            {
              id: mine,
              provider: "telegram",
              accountKind: "bot",
              status: "connected",
              connectionId: null
            },
            {
              id: foreign[0]!.id,
              provider: "telegram",
              accountKind: "bot",
              status: "connected",
              connectionId: null
            }
          ]);

          expect(summaries.get(foreign[0]!.id)!.health).toBeNull();

          // The RLS wall ALONE (as `awcms_app`): even when the foreign tenant's
          // own id is passed as the tenant filter, the transaction is bound to
          // this tenant and the foreign rows do not exist for it.
          const bypassed = await listAccountSummaries(tx, other[0]!.id, [
            {
              id: foreign[0]!.id,
              provider: "telegram",
              accountKind: "bot",
              status: "connected",
              connectionId: null
            }
          ]);

          expect(bypassed.get(foreign[0]!.id)!.health).toBeNull();
        });
      });
    });

    describe("listParentCandidates", () => {
      test("equals the endpoint's assignment rule (operator) for every combination", async () => {
        if (!handlerReady) return;

        const caller = await seedUser(env.tenantId, "parent-caller", [
          READ,
          CONNECT
        ]);
        const combos: {
          mode: "assigned" | "tenant_wide";
          kind: "viewer" | "operator" | "owner" | null;
        }[] = [];

        for (const mode of ["assigned", "tenant_wide"] as const) {
          for (const kind of [null, "viewer", "operator", "owner"] as const) {
            combos.push({ mode, kind });
          }
        }

        const seeded: {
          id: string;
          mode: "assigned" | "tenant_wide";
          kind: string | null;
        }[] = [];

        for (const combo of combos) {
          const id = await seedWaba({ accessMode: combo.mode });

          if (combo.kind) await assign(id, caller.tenantUserId, combo.kind);
          seeded.push({ id, ...combo });
        }

        for (const bypass of [false, true]) {
          await inTenant(async (tx) => {
            const offered = new Set(
              (
                await listParentCandidates(tx, env.tenantId, {
                  tenantUserId: caller.tenantUserId,
                  bypass
                })
              ).map((candidate) => candidate.id)
            );

            for (const row of seeded) {
              const endpoint = await isAccountVisibleTo(
                tx,
                env.tenantId,
                row.id,
                caller.tenantUserId,
                bypass,
                "operator"
              );

              expect({ ...row, bypass, offered: offered.has(row.id) }).toEqual({
                ...row,
                bypass,
                offered: endpoint
              });
            }

            // The mutation this test exists to catch: an offer that is wider than
            // the endpoint. At least one combination must be refused, one allowed.
            expect(seeded.some((row) => offered.has(row.id))).toBe(true);
            expect(seeded.some((row) => !offered.has(row.id))).toBe(
              bypass ? false : true
            );
          });
        }
      });

      test("a revoked, disabled or deleted account, a non-parent kind and an unauthorised bot are not offered", async () => {
        if (!handlerReady) return;

        const keep = await seedWaba();
        const authorizedBot = await seedBot({
          publishAuthorized: true,
          status: "connected"
        });

        await seedWaba({ status: "revoked" });
        await seedWaba({ status: "disabled" });
        await seedWaba({ deleted: true });
        await seedDevice(); // not a parent kind
        await seedBot({ publishAuthorized: false }); // nobody authorised it

        await inTenant(async (tx) => {
          const offered = (
            await listParentCandidates(tx, env.tenantId, {
              tenantUserId: env.ownerTenantUserId,
              bypass: true
            })
          ).map((candidate) => candidate.id);

          expect(offered.sort()).toEqual([keep, authorizedBot].sort());
        });
      });

      test("a parent in a scope the caller does not cover is not offered, and the list is not the filtered one", async () => {
        if (!handlerReady) return;

        const covered = await seedOffice("cov");
        const foreign = await seedOffice("far");
        const inCovered = await seedWaba({ officeId: covered });
        const inForeign = await seedWaba({ officeId: foreign });
        const caller = await seedUser(env.tenantId, "scoped", [READ, CONNECT]);

        await holdScope(caller.tenantUserId, covered);

        const offered = await screenFor(
          caller.sessionHash,
          async ({ tx, context }) =>
            (
              await listParentCandidates(tx, env.tenantId, {
                tenantUserId: caller.tenantUserId,
                bypass: await canSeeAllAccounts(context),
                scopeAllowed: (scope) =>
                  scopeCoveredFor(
                    context,
                    {
                      moduleKey: "channel_accounts",
                      activityCode: "accounts",
                      action: "read"
                    },
                    scope
                  )
              })
            ).map((candidate) => candidate.id)
        );

        expect(offered).toEqual([inCovered]);
        expect(offered).not.toContain(inForeign);
      });
    });

    describe("listParentCandidates, the limit and the guard", () => {
      test("a scope-confined caller's own parents are not lost under a hundred newer ones of other scopes", async () => {
        if (!handlerReady) return;

        const mine = await seedOffice("keep");
        const theirs = await seedOffice("other");
        const caller = await seedUser(env.tenantId, "limit", [READ, CONNECT]);

        await holdScope(caller.tenantUserId, mine);

        const kept = await seedWaba({ officeId: mine });

        // 130 NEWER parents of a scope the caller does not hold: more than the
        // limit, all refused, so a LIMIT applied before the scope filter would
        // leave the caller none.
        await admin()`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, status, business_scope_type, business_scope_id,
             access_mode, created_at)
          SELECT ${env.tenantId}, 'whatsapp_cloud', 'waba', 'LIM-' || n,
                 'Limit ' || n, 'api_token', 'pending', 'office', ${theirs},
                 'tenant_wide', now() + (n || ' seconds')::interval
          FROM generate_series(1, 130) AS n
        `;

        const offered = await screenFor(
          caller.sessionHash,
          async ({ tx, context }) =>
            (
              await listParentCandidates(tx, env.tenantId, {
                tenantUserId: caller.tenantUserId,
                bypass: await canSeeAllAccounts(context),
                scopeAllowed: (scope) =>
                  scopeCoveredFor(context, CONNECT_GUARD, scope, undefined, {
                    recordDecision: false
                  })
              })
            ).map((candidate) => candidate.id)
        );

        expect(offered).toEqual([kept]);
      });

      test("the parent scope is decided with the CONNECT guard, which can differ from the read guard", async () => {
        if (!handlerReady) return;

        const office = await seedOffice("guards");
        // Reads accounts in the office but may not create one.
        const reader = await seedUser(env.tenantId, "reader-only", [READ]);

        await holdScope(reader.tenantUserId, office);

        const decided = await screenFor(
          reader.sessionHash,
          async ({ context }) => ({
            read: await scopeCoveredFor(context, READ_GUARD, {
              type: "office",
              id: office
            }),
            connect: await scopeCoveredFor(context, CONNECT_GUARD, {
              type: "office",
              id: office
            })
          })
        );

        // The divergence is real: the two guards give different answers, so the
        // page choosing the wrong one would offer a parent the endpoint refuses.
        expect(decided).toEqual({ read: true, connect: false });
      });
    });

    describe("loadRegistrationScopeOptions", () => {
      const guard = {
        moduleKey: "channel_accounts",
        activityCode: "accounts",
        action: "create"
      } as const;
      type Options = Awaited<ReturnType<typeof loadRegistrationScopeOptions>>;

      /** What the endpoint would do with each office: `null` = accepted. */
      async function endpointAccepts(
        sessionHash: string,
        officeIds: readonly string[]
      ): Promise<Set<string>> {
        const decided = await screenFor(sessionHash, async ({ context }) => {
          const accepted: string[] = [];

          for (const id of officeIds) {
            const refusal = await authorizeRequestedScope(context, guard, {
              type: "office",
              id
            });

            if (refusal === null) accepted.push(id);
          }

          return accepted;
        });

        return new Set(
          decided === "denied" || decided === "error" ? [] : decided
        );
      }

      test("an office is offered exactly when the endpoint accepts it, for every kind of caller", async () => {
        if (!handlerReady) return;

        const a = await seedOffice("a");
        const b = await seedOffice("b");
        const gone = await seedOffice("gone");

        await admin()`UPDATE awcms_offices SET status = 'inactive' WHERE id = ${gone}`;

        const plain = await seedUser(env.tenantId, "plain", [READ, CONNECT]);
        const confined = await seedUser(env.tenantId, "confined", [
          READ,
          CONNECT
        ]);

        await holdScope(confined.tenantUserId, a);

        const everyone = [
          { who: "owner", session: env.ownerSessionHash },
          { who: "plain", session: plain.sessionHash },
          { who: "confined", session: confined.sessionHash }
        ];
        const offeredBy: Record<string, string[]> = {};

        for (const caller of everyone) {
          const options = (await screenFor(caller.session, ({ context }) =>
            loadRegistrationScopeOptions(context, guard)
          )) as Options;
          const offered = options.options.map((option) => option.id);
          const accepted = await endpointAccepts(caller.session, [a, b]);

          offeredBy[caller.who] = offered;
          // The parity this finding is about: nothing is offered that the
          // endpoint would refuse, and nothing it accepts is withheld.
          expect(new Set(offered)).toEqual(accepted);
          // An inactive office is never offered, to anyone.
          expect(offered).not.toContain(gone);
          expect(
            options.options.every((option) => option.type === "office")
          ).toBe(true);
        }

        // The probe of the audit: a caller with only accounts.read and
        // accounts.create, who covers no scope, is shown no office.
        expect(offeredBy.plain).toEqual([]);
        // A confined caller sees exactly the office they hold.
        expect(offeredBy.confined).toEqual([a]);
        // And the comparison is not vacuous: someone is offered something.
        expect(
          (offeredBy.owner?.length ?? 0) + (offeredBy.confined?.length ?? 0)
        ).toBeGreaterThan(0);
      });

      test("confined is reported for a caller with a scope assignment, and not for one without", async () => {
        if (!handlerReady) return;

        const mine = await seedOffice("mine");
        const confined = await seedUser(env.tenantId, "c1", [READ, CONNECT]);
        const free = await seedUser(env.tenantId, "c2", [READ, CONNECT]);

        await holdScope(confined.tenantUserId, mine);

        const forConfined = (await screenFor(
          confined.sessionHash,
          ({ context }) => loadRegistrationScopeOptions(context, guard)
        )) as Options;
        const forFree = (await screenFor(free.sessionHash, ({ context }) =>
          loadRegistrationScopeOptions(context, guard)
        )) as Options;

        expect(forConfined.confined).toBe(true);
        expect(forFree.confined).toBe(false);
      });

      test("a confined caller who covers no ACTIVE office is offered nothing", async () => {
        if (!handlerReady) return;

        await seedOffice("lonely");

        const caller = await seedUser(env.tenantId, "no-scope", [
          READ,
          CONNECT
        ]);
        const other = await seedOffice("elsewhere");

        // Confined to ONE scope that is then deactivated: nothing resolvable left.
        await holdScope(caller.tenantUserId, other);
        await admin()`UPDATE awcms_offices SET status = 'inactive' WHERE id = ${other}`;

        const options = (await screenFor(caller.sessionHash, ({ context }) =>
          loadRegistrationScopeOptions(context, guard)
        )) as Options;

        expect(options.confined).toBe(true);
        expect(options.options).toEqual([]);
      });
    });

    describe("loadConnectionSubjects", () => {
      const WRITE = [
        READ,
        CONNECT,
        "channel_accounts.accounts.revoke"
      ] as const;

      /** An active publishing authorization naming `subject`. */
      async function seedGrant(
        subject: string | null,
        options: {
          state?: string;
          connectedBy?: string;
          officeId?: string;
          tenantId?: string;
        } = {}
      ): Promise<string> {
        const rows = (await admin()`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, connected_by,
             external_subject_id, business_scope_type, business_scope_id)
          VALUES (${options.tenantId ?? env.tenantId}, 'instagram', 'oauth2',
                  ${options.state ?? "active"}, ${options.connectedBy ?? null},
                  ${subject}, ${options.officeId ? "office" : null},
                  ${options.officeId ?? null})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      }

      /** An account left on an expired authorization, and its identity. */
      async function seedHolder(seed: Partial<AccountSeed> = {}) {
        const previous = await seedGrant(null, { state: "expired" });
        const id = await seedAccount({
          provider: "instagram",
          kind: "professional_account",
          auth: "oauth2",
          status: "degraded",
          connectionId: previous,
          ...seed
        });
        const rows = (await admin()`
          SELECT external_id FROM awcms_channel_accounts WHERE id = ${id}
        `) as { external_id: string }[];

        return { id, subject: rows[0]!.external_id };
      }

      async function load(sessionHash: string, ids: readonly string[]) {
        let asked = 0;
        const subjects = await screenFor(sessionHash, async (input) => {
          const listed = await listConnections(input.tx, env.tenantId, {
            provider: null,
            limit: 100,
            cursor: null
          });

          if (!listed.ok) throw new Error("fixture: connections");

          const found = listed.items.filter((item) => ids.includes(item.id));

          return loadConnectionSubjects(input.context, found, {
            mayConnect: true,
            mayDisconnect: async () => {
              asked += 1;

              return true;
            }
          });
        });

        if (typeof subjects === "string") throw new Error(subjects);

        return { subjects, asked };
      }

      test("eligible for the starter, visible for another, nothing for a person who cannot see the account", async () => {
        if (!handlerReady) return;

        const owner = await seedUser(env.tenantId, "cs-owner", WRITE);
        const other = await seedUser(env.tenantId, "cs-other", WRITE);
        const outsider = await seedUser(env.tenantId, "cs-out", WRITE);
        const holder = await seedHolder({ accessMode: "assigned" });

        await assign(holder.id, owner.tenantUserId, "owner");
        await assign(holder.id, other.tenantUserId, "owner");

        const grant = await seedGrant(holder.subject, {
          connectedBy: owner.tenantUserId
        });

        const eligible = await load(owner.sessionHash, [grant]);

        expect(eligible.subjects[grant]).toMatchObject({
          hasSubject: true,
          account: { access: "eligible", id: holder.id, current: false }
        });
        // An expired previous authorization has to be ended: asked once.
        expect(eligible.asked).toBe(1);
        // Not the starter of the new authorization: the route refuses them.
        expect(
          (await load(other.sessionHash, [grant])).subjects[grant]!.account
        ).toMatchObject({ access: "visible" });
        expect(
          (await load(outsider.sessionHash, [grant])).subjects[grant]!.account
        ).toEqual({ access: "hidden" });
      });

      test("an authorization for a scope that does not cover the account can be used by nobody", async () => {
        if (!handlerReady) return;

        const office = await seedOffice("cs-office");
        const holder = await seedHolder();
        const grant = await seedGrant(holder.subject, { officeId: office });

        expect(
          (await load(env.ownerSessionHash, [grant])).subjects[grant]!.account
        ).toMatchObject({ access: "wrong_scope" });
      });

      test("an account outside the office a person is confined to is not named", async () => {
        if (!handlerReady) return;

        const inside = await seedOffice("cs-inside");
        const outside = await seedOffice("cs-outside");
        const confined = await seedUser(env.tenantId, "cs-confined", WRITE);

        await holdScope(confined.tenantUserId, inside);

        const near = await seedHolder({ officeId: inside });
        const far = await seedHolder({ officeId: outside });
        const grants = [
          await seedGrant(near.subject),
          await seedGrant(far.subject)
        ];
        const { subjects } = await load(confined.sessionHash, grants);

        // The covered account shows that the scope decides, not the fixture.
        expect(subjects[grants[0]!]!.account).toMatchObject({
          access: "visible"
        });
        expect(subjects[grants[1]!]!.account).toEqual({ access: "hidden" });
      });

      test("another tenant's connection is not read", async () => {
        if (!handlerReady) return;

        const tenant = (await admin()`
          INSERT INTO awcms_tenants (tenant_code, tenant_name)
          VALUES ('cs-other', 'Other')
          RETURNING id
        `) as { id: string }[];
        const foreign = await seedGrant("ID-FOREIGN", {
          tenantId: tenant[0]!.id
        });
        const subjects = await screenFor(
          env.ownerSessionHash,
          async ({ tx, context }) => {
            const rows = (await admin()`
              SELECT id FROM awcms_channel_provider_connections
              WHERE id = ${foreign}
            `) as { id: string }[];
            const listed = await listConnections(tx, env.tenantId, {
              provider: null,
              limit: 100,
              cursor: null
            });

            expect(rows.length).toBe(1);
            expect(listed.ok && listed.items.length).toBe(0);

            // Even named directly, the tenant predicate and RLS keep it out.
            return loadConnectionSubjects(
              context,
              [{ id: foreign, grantState: "active" } as never],
              { mayConnect: true, mayDisconnect: async () => true }
            );
          }
        );

        expect(subjects).toEqual({});
      });

      test("adds no deny row per connection", async () => {
        if (!handlerReady) return;

        const reader = await seedUser(env.tenantId, "cs-read", [READ]);
        const grants: string[] = [];
        const addGrant = async () => {
          const holder = await seedHolder();

          grants.push(await seedGrant(holder.subject));
        };
        const denies = async () =>
          (
            (await admin()`
              SELECT count(*)::int AS n FROM awcms_abac_decision_logs
              WHERE tenant_id = ${env.tenantId} AND decision = 'deny'
            `) as { n: number }[]
          )[0]!.n;
        const deniesOfOneLoad = async () => {
          const before = await denies();

          await load(reader.sessionHash, grants);

          return (await denies()) - before;
        };

        await addGrant();
        const few = await deniesOfOneLoad();

        await addGrant();
        await addGrant();
        await addGrant();

        expect(await deniesOfOneLoad()).toBe(few);
      });
    });
  }
);
