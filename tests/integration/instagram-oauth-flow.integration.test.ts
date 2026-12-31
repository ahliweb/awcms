/**
 * The Instagram Login authorisation, end to end, through the REAL engines
 * (Issue #1147, owner decision of 2026-12-10), against a real PostgreSQL and a
 * FAKE Instagram (no network, no real account, no real app secret):
 *
 *   start (real connector adapter) -> callback (state checks, hand-off) ->
 *   token exchange job (the token role, outside any request transaction) ->
 *   an active grant -> a channel account bound to it.
 *
 * It proves the chain holds together with the connector registered, which the
 * unit tests of either half cannot:
 *
 *   * the redirect URI the exchange sends to Instagram is byte for byte the one
 *     the authorisation URL carried (Instagram refuses a code otherwise), and no
 *     PKCE verifier exists or is sent;
 *   * the long-lived token is the only secret left in the store, the code and
 *     the state are in no row, and the audit trail carries closed values only;
 *   * a bad, reused, expired, foreign-tenant or foreign-person state ends in
 *     one STATE_INVALID and creates no connection, a denial creates none either;
 *   * a refusal by Instagram (a lost answer, a personal account, a grant without
 *     the publish permission) ends the hand-off with a declared code, stores no
 *     token and never calls Instagram with the same code twice;
 *   * the resulting connection is one an Instagram account can be registered
 *     against, which is the grant the publishing adapter reads.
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
  getOwnerSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import type { SsrfGuardResult } from "../../src/lib/auth/ssrf-guard";
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createAccount } from "../../src/modules/channel-accounts/application/account-directory";
import {
  completeOAuthCallback,
  startOAuthGrant
} from "../../src/modules/channel-accounts/application/connection-directory";
import {
  clearChannelOAuthAdaptersForTests,
  registerChannelOAuthAdapter
} from "../../src/modules/channel-accounts/application/oauth-adapter-registry";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import type { SocialPublishHttp } from "../../src/modules/social-publishing/domain/social-publish-adapter";
import { createInstagramOAuthAdapter } from "../../src/modules/social-publishing/infrastructure/instagram-oauth";
import { createInstagramTokenExchanger } from "../../src/modules/social-publishing/infrastructure/instagram-token-exchange";
import { runTokenExchangeJob } from "../../scripts/social-publishing-token-exchange";

const TENANT_A = "a1147002-0000-4000-8000-00000000000a";
const TENANT_B = "a1147002-0000-4000-8000-00000000000b";
const USER_A = "a1147002-0000-4000-8000-0000000000a1";
const USER_A2 = "a1147002-0000-4000-8000-0000000000a2";
const USER_B = "a1147002-0000-4000-8000-0000000000b1";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1147-oauth-flow-fixture-password";
const APP_ID = "1234567890";
const APP_URL = "https://cms.example.test";
const CALLBACK = `${APP_URL}/api/v1/channel-accounts/connections/oauth/callback`;
const CORRELATION = "a1147002-0000-4000-8000-0000000000cc";
const CODE = "AQ-fixture-ig-code-flow-0001";
const SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish"
];
const SHORT = "IGTEST-flow-short-lived-0000001";
const LONG = "IGTEST-flow-long-lived-00000002";
const IG_ID = "17841400000000002";
const ENV = { APP_URL } as unknown as NodeJS.ProcessEnv;

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(41)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);

let roleLogin: Bun.SQL | undefined;

function loginUrl(user: string, password: string, database: string): string {
  const url = new URL(process.env.DATABASE_URL!);

  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;

  return url.toString();
}

const inTenant = <T>(tenantId: string, work: (tx: Bun.SQL) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, (tx) => work(tx));

async function seedTenant(
  tenantId: string,
  code: string,
  users: string[]
): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${code}, ${code})
  `;

  for (const userId of users) {
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', ${`op-${userId.slice(-4)}`}) RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenantId}, ${profile[0]!.id}, ${`op-${userId.slice(-4)}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];

    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${userId}, ${tenantId}, ${identity[0]!.id})
    `;
  }
}

/** The one session of each person in this file (ADR-0205: a flow belongs to it). */
const inSession = (tenantUserId: string) => ({
  tenantUserId,
  sessionId: tenantUserId
});

/** Start a flow as `actor` and return the `state` query value of the authorisation URL. */
async function startFlow(
  tenantId: string,
  actor: string,
  now = new Date(),
  scopes: string[] = SCOPES
): Promise<{ authorizationUrl: URL; state: string }> {
  const result = await inTenant(tenantId, (tx) =>
    startOAuthGrant(
      tx,
      store,
      tenantId,
      inSession(actor),
      {
        provider: "instagram",
        purpose: "publishing",
        scopes,
        businessScope: null
      },
      now,
      ENV
    )
  );

  if (result.outcome !== "started") throw new Error(JSON.stringify(result));

  const authorizationUrl = new URL(result.authorizationUrl);

  return {
    authorizationUrl,
    state: authorizationUrl.searchParams.get("state")!
  };
}

const callback = (
  tenantId: string,
  actor: string,
  state: string,
  options: {
    now?: Date;
    code?: string | null;
    providerError?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
) =>
  inTenant(tenantId, (tx) =>
    completeOAuthCallback(
      tx,
      store,
      tenantId,
      inSession(actor),
      {
        stateParam: state,
        code: options.code === undefined ? CODE : options.code,
        providerError: options.providerError ?? false
      },
      options.now ?? new Date(),
      options.env ?? ENV
    )
  );

async function connectionRows() {
  return (await getAdminSql()`
    SELECT id, provider, grant_state, access_secret_id, pending_code_secret_id,
           granted_scopes, connected_by,
           expires_at > now() + interval '50 days' AS expires_far
    FROM awcms_channel_provider_connections ORDER BY created_at
  `) as {
    id: string;
    provider: string;
    grant_state: string;
    access_secret_id: string | null;
    pending_code_secret_id: string | null;
    granted_scopes: string[];
    connected_by: string;
    expires_far: boolean | null;
  }[];
}

/** Everything the tenant stored as a secret, decrypted. */
async function allPlaintexts(): Promise<string[]> {
  return withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
    const rows = (await tx`
      SELECT id, purpose FROM awcms_channel_secrets WHERE tenant_id = ${TENANT_A}
    `) as { id: string; purpose: string }[];
    const out: string[] = [];

    for (const row of rows) {
      out.push(
        await store.resolve(tx, {
          tenantId: TENANT_A,
          secretId: row.id,
          purpose: row.purpose as never
        })
      );
    }

    return out;
  });
}

async function everythingPersisted(): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT to_jsonb(t)::text AS row FROM awcms_channel_accounts t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_secrets t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_provider_connections t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_channel_oauth_states t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_audit_events t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}

// ---------------------------------------------------------------------------
// The fake Instagram
// ---------------------------------------------------------------------------

type Request = { method: string; url: string; body: string };

function fakeInstagram(
  over: {
    permissions?: string;
    accountType?: string;
    lostAt?: "code" | "long" | "me";
  } = {}
): { http: SocialPublishHttp; requests: Request[] } {
  const requests: Request[] = [];
  const answer = (status: number, body: unknown): SsrfGuardResult => ({
    ok: true,
    response: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" }
    })
  });
  const http: SocialPublishHttp = async (url, init) => {
    const parsed = new URL(url);

    requests.push({
      method: init?.method ?? "GET",
      url,
      body: typeof init?.body === "string" ? init.body : ""
    });

    if (parsed.hostname === "api.instagram.com") {
      return over.lostAt === "code"
        ? { ok: false, reason: "request_failed" }
        : answer(200, {
            data: [
              {
                access_token: SHORT,
                user_id: IG_ID,
                permissions: over.permissions ?? SCOPES.join(",")
              }
            ]
          });
    }

    if (parsed.pathname === "/access_token") {
      return over.lostAt === "long"
        ? { ok: false, reason: "request_failed" }
        : answer(200, {
            access_token: LONG,
            token_type: "bearer",
            expires_in: 5183944
          });
    }

    if (parsed.pathname.endsWith("/me")) {
      return over.lostAt === "me"
        ? { ok: false, reason: "request_failed" }
        : answer(200, {
            data: [
              { user_id: IG_ID, account_type: over.accountType ?? "BUSINESS" }
            ]
          });
    }

    throw new Error(`unexpected Graph URL ${url}`);
  };

  return { http, requests };
}

const runExchange = (http: SocialPublishHttp) =>
  runTokenExchangeJob(roleLogin!, {
    exchangers: [
      createInstagramTokenExchanger({
        appId: APP_ID,
        appSecret: "fixture-app-secret-not-real",
        http
      })
    ],
    redirectUri: CALLBACK,
    correlationId: CORRELATION,
    store
  });

const suite = integrationEnabled ? describe : describe.skip;

suite("Instagram Login: start, callback and token exchange together", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;

    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    roleLogin = new Bun.SQL(loginUrl(ROLE, ROLE_PASSWORD, database), {
      max: 2
    });
  });

  afterAll(async () => {
    await roleLogin?.close({ timeout: 1 });
    roleLogin = undefined;
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    clearChannelOAuthAdaptersForTests();
    registerChannelOAuthAdapter(createInstagramOAuthAdapter(APP_ID));
    await seedTenant(TENANT_A, "ig1147-flow-a", [USER_A, USER_A2]);
    await seedTenant(TENANT_B, "ig1147-flow-b", [USER_B]);
  });

  afterEach(() => {
    clearChannelOAuthAdaptersForTests();
  });

  test("the whole chain: the callback hands off, the job exchanges with the SAME redirect URI and no verifier, one token is stored, and an Instagram account binds to the grant", async () => {
    const { authorizationUrl, state } = await startFlow(TENANT_A, USER_A);

    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(CALLBACK);

    const handed = await callback(TENANT_A, USER_A, state);

    expect(handed.outcome).toBe("handed_off");

    const pending = await connectionRows();

    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      provider: "instagram",
      grant_state: "pending",
      connected_by: USER_A
    });

    const graph = fakeInstagram();
    const summary = await runExchange(graph.http);

    expect(summary.totals).toMatchObject({
      claimed: 1,
      activated: 1,
      errors: 0
    });

    // What Instagram was sent: our client id, the exact callback the person was
    // sent through, the code once, and no PKCE material.
    const exchange = graph.requests.find((r) =>
      r.url.includes("oauth/access_token")
    )!;
    const form = new URLSearchParams(exchange.body);

    expect(Object.fromEntries(form)).toEqual({
      client_id: APP_ID,
      client_secret: "fixture-app-secret-not-real",
      grant_type: "authorization_code",
      redirect_uri: authorizationUrl.searchParams.get("redirect_uri")!,
      code: CODE
    });

    const [grant] = await connectionRows();

    expect(grant).toMatchObject({
      grant_state: "active",
      pending_code_secret_id: null,
      granted_scopes: SCOPES,
      expires_far: true
    });
    // The long-lived token is the only secret left: no code, no short-lived token.
    expect(await allPlaintexts()).toEqual([LONG]);

    const persisted = await everythingPersisted();

    for (const secret of [CODE, SHORT, LONG, state.split(".")[1]!]) {
      expect(persisted, secret).not.toContain(secret);
    }

    // An Instagram Professional account binds to this grant: the shape the
    // publishing adapter reads (it re-checks the token's owner on every publish).
    const account = await inTenant(TENANT_A, (tx) =>
      createAccount(tx, TENANT_A, USER_A, {
        provider: "instagram",
        accountKind: "professional_account",
        authMode: "oauth2",
        externalId: IG_ID,
        displayName: "Shop",
        businessScope: null,
        connectionId: grant!.id,
        parentAccountId: null
      })
    );

    expect(account.outcome).toBe("created");
  });

  test("a bad, reused, expired, foreign-tenant and foreign-person state each end in STATE_INVALID and create no connection", async () => {
    const { state } = await startFlow(TENANT_A, USER_A);
    const token = state.split(".")[1]!;
    const refused = { outcome: "refused", code: "STATE_INVALID" } as const;

    // Forged and garbled.
    expect(
      await callback(TENANT_A, USER_A, `${TENANT_A}.${"A".repeat(43)}`)
    ).toEqual(refused);
    expect(await callback(TENANT_A, USER_A, "not-a-state")).toEqual(refused);
    expect(await callback(TENANT_A, USER_A, "")).toEqual(refused);

    // Another person of the same tenant, and another tenant (its own state
    // prefix, and then the real tenant prefix replayed under tenant B's id).
    expect(await callback(TENANT_A, USER_A2, state)).toEqual(refused);
    expect(await callback(TENANT_B, USER_B, `${TENANT_B}.${token}`)).toEqual(
      refused
    );
    expect(await callback(TENANT_B, USER_B, state)).toEqual(refused);
    expect(await connectionRows()).toHaveLength(0);

    // The refusals did not spend the state: its owner still completes it, once.
    expect((await callback(TENANT_A, USER_A, state)).outcome).toBe(
      "handed_off"
    );
    expect(await callback(TENANT_A, USER_A, state)).toEqual(refused);
    expect(await connectionRows()).toHaveLength(1);

    // Expired: a state is valid for ten minutes and not a second longer.
    const issued = new Date("2026-12-10T10:00:00.000Z");
    const old = await startFlow(TENANT_A, USER_A, issued);

    expect(
      await callback(TENANT_A, USER_A, old.state, {
        now: new Date(issued.getTime() + 600_000)
      })
    ).toEqual(refused);
    expect(
      (
        await callback(TENANT_A, USER_A, old.state, {
          now: new Date(issued.getTime() + 599_000)
        })
      ).outcome
    ).toBe("handed_off");
  });

  test("a callback on a deployment whose redirect URI differs from the one the flow started with is refused, and is not spent", async () => {
    const { state } = await startFlow(TENANT_A, USER_A);
    const elsewhere = {
      APP_URL: "https://evil.example.test"
    } as unknown as NodeJS.ProcessEnv;

    expect(await callback(TENANT_A, USER_A, state, { env: elsewhere })).toEqual(
      {
        outcome: "refused",
        code: "STATE_INVALID"
      }
    );
    // No declared origin at all is refused the same way.
    expect(
      await callback(TENANT_A, USER_A, state, {
        env: {} as unknown as NodeJS.ProcessEnv
      })
    ).toEqual({ outcome: "refused", code: "STATE_INVALID" });
    expect(await connectionRows()).toHaveLength(0);
    expect((await callback(TENANT_A, USER_A, state)).outcome).toBe(
      "handed_off"
    );
  });

  test("a denial by the person creates no connection and spends the state", async () => {
    const { state } = await startFlow(TENANT_A, USER_A);
    const denied = await callback(TENANT_A, USER_A, state, {
      code: null,
      providerError: true
    });

    expect(denied.outcome).toBe("denied_by_provider");
    expect(await connectionRows()).toHaveLength(0);
    expect(await callback(TENANT_A, USER_A, state)).toEqual({
      outcome: "refused",
      code: "STATE_INVALID"
    });
  });

  test("a scope outside the publishing pair is refused before anything is written", async () => {
    for (const scopes of [
      ["instagram_business_basic"],
      [...SCOPES, "instagram_business_manage_messages"]
    ]) {
      const result = await inTenant(TENANT_A, (tx) =>
        startOAuthGrant(
          tx,
          store,
          TENANT_A,
          inSession(USER_A),
          {
            provider: "instagram",
            purpose: "publishing",
            scopes,
            businessScope: null
          },
          new Date(),
          ENV
        )
      );

      expect(result).toEqual({
        outcome: "refused",
        code: "SCOPES_NOT_PERMITTED"
      });
    }

    expect(await everythingPersisted()).not.toContain("oauth_state");
    expect(
      (
        await getAdminSql()`SELECT count(*)::int AS n FROM awcms_channel_oauth_states`
      )[0].n
    ).toBe(0);
  });

  test("Instagram refusing the exchange (a personal account, a missing publish permission, a lost answer) ends the hand-off with a declared code, stores no token, and never sends the code twice", async () => {
    for (const [over, code] of [
      [{ accountType: "PERSONAL" }, "IG_ACCOUNT_NOT_PROFESSIONAL"],
      [{ permissions: "instagram_business_basic" }, "IG_PUBLISH_SCOPE_MISSING"],
      [{ lostAt: "code" as const }, "IG_CODE_EXCHANGE_ANSWER_LOST"]
    ] as const) {
      const { state } = await startFlow(TENANT_A, USER_A);

      await callback(TENANT_A, USER_A, state);

      const graph = fakeInstagram(over);

      await runExchange(graph.http);

      const row = (await connectionRows()).at(-1)!;

      expect(row.grant_state, code).toBe("failed");
      expect(row.access_secret_id).toBeNull();
      expect(row.pending_code_secret_id).toBeNull();

      const audit = (await getAdminSql()`
        SELECT attributes FROM awcms_audit_events
        WHERE resource_id = ${row.id}
      `) as { attributes: Record<string, unknown> }[];

      expect(audit.map((entry) => entry.attributes.code)).toEqual([code]);

      const again = fakeInstagram(over);

      await runExchange(again.http);
      expect(again.requests).toHaveLength(0);
    }

    expect(await allPlaintexts()).toEqual([]);
    expect(await everythingPersisted()).not.toMatch(/IGTEST|AQ-fixture/);
  });
});
