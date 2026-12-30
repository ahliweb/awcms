/**
 * The Instagram token path through the REAL exchange and refresh engines
 * (ADR-0174 slices S2 and S3, Issue #1147), on a real login as the token role
 * `awcms_social_token`, with the real Instagram exchanger and refresher behind a
 * FAKE Instagram Graph (no network, no real account):
 *
 *   * a hand-off is exchanged into ONE active grant: the long-lived token is the
 *     only secret stored (the short-lived token, the code and the verifier are
 *     in no row), there is no refresh token, the granted scopes and the expiry
 *     are those the database guards admit, and the audit row carries closed
 *     values only;
 *   * a personal account, a grant without the publish permission and a lost
 *     answer end the hand-off with a declared code, store nothing and never call
 *     the provider with the same code again;
 *   * a refresh swaps the token in ONE statement (the old ciphertext is gone,
 *     the expiry moves out), a permanent refusal ends the grant, a plain refusal
 *     backs off, and neither writes more than closed values.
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
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import type { SocialPublishHttp } from "../../src/modules/social-publishing/domain/social-publish-adapter";
import { createInstagramTokenExchanger } from "../../src/modules/social-publishing/infrastructure/instagram-token-exchange";
import { createInstagramTokenRefresher } from "../../src/modules/social-publishing/infrastructure/instagram-token-refresh";
import { runTokenExchangeJob } from "../../scripts/social-publishing-token-exchange";
import { runTokenRefreshJob } from "../../scripts/social-publishing-token-refresh";

const TENANT_A = "a1147001-0000-4000-8000-00000000000a";
const ACTOR_A = "a1147001-0000-4000-8000-0000000000fa";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1147-token-fixture-password";
const REDIRECT =
  "https://budget.example/api/v1/channel-accounts/oauth/callback";
const CORRELATION = "a1147001-0000-4000-8000-0000000000cc";
const CODE = "AQ-fixture-ig-code-0001";
const SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish"
];
const SHORT = "IGTEST-short-lived-0000000000001";
const LONG = "IGTEST-long-lived-00000000000002";
const REFRESHED = "IGTEST-refreshed-0000000000003";
const OLD = "IGTEST-old-token-000000000000004";
const IG_ID = "17841400000000001";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 7) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(37)}`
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

const asApp = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

async function putSecret(
  purpose: string,
  plaintext: string,
  tenantId = TENANT_A
): Promise<string> {
  const stored = await asApp(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: purpose as never,
      plaintext,
      createdBy: null
    })
  );

  return stored.secretId;
}

async function secretExists(id: string): Promise<boolean> {
  return (
    (
      (await getAdminSql()`
        SELECT 1 FROM awcms_channel_secrets WHERE id = ${id}
      `) as unknown[]
    ).length === 1
  );
}

/** Every stored secret of the tenant, decrypted. */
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

let stateSeq = 0;

/** A verified callback's hand-off, as `completeOAuthCallback` leaves it. */
async function seedHandoff(): Promise<{
  connectionId: string;
  codeId: string;
  pkceId: string;
}> {
  const admin = getAdminSql();
  const pkceId = await putSecret("oauth_pkce_verifier", "verifier");
  const codeId = await putSecret("oauth_authorization_code", CODE);
  const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
  const state = (await admin`
    INSERT INTO awcms_channel_oauth_states
      (tenant_id, provider, state_hash, initiated_by, pkce_secret_id,
       redirect_uri_hash, requested_scopes, expires_at, consumed_at)
    VALUES (${TENANT_A}, 'instagram', ${hash((stateSeq += 1))}, ${ACTOR_A},
            ${pkceId}, ${hash(999)}, ${admin.array(SCOPES, "text")},
            now() + interval '10 minutes', now())
    RETURNING id
  `) as { id: string }[];
  const connection = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, oauth_state_id,
       pending_code_secret_id, connected_by, created_at)
    VALUES (${TENANT_A}, 'instagram', 'oauth2', 'pending', ${state[0]!.id},
            ${codeId}, ${ACTOR_A}, now() - interval '1 minute')
    RETURNING id
  `) as { id: string }[];

  return { connectionId: connection[0]!.id, codeId, pkceId };
}

async function connection(id: string) {
  return (
    (await getAdminSql()`
      SELECT id, grant_state, access_secret_id, refresh_secret_id,
             pending_code_secret_id, granted_scopes, external_subject_id,
             refresh_failure_count,
             expires_at > now() + interval '50 days' AS expires_far,
             expires_at > now() + interval '30 minutes' AS expires_later
      FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as {
      id: string;
      grant_state: string;
      access_secret_id: string | null;
      refresh_secret_id: string | null;
      pending_code_secret_id: string | null;
      granted_scopes: string[];
      external_subject_id: string | null;
      refresh_failure_count: number;
      expires_far: boolean;
      expires_later: boolean;
    }[]
  )[0]!;
}

async function auditOf() {
  return (await getAdminSql()`
    SELECT action, severity, resource_id, attributes, message
    FROM awcms_audit_events
    WHERE tenant_id = ${TENANT_A} AND module_key = 'channel_accounts'
    ORDER BY created_at, id
  `) as {
    action: string;
    severity: string;
    resource_id: string;
    attributes: Record<string, unknown>;
    message: string;
  }[];
}

// ---------------------------------------------------------------------------
// The fake Instagram Graph
// ---------------------------------------------------------------------------

type Request = { method: string; url: string; body: string };

function fakeInstagram(
  over: {
    permissions?: string;
    accountType?: string;
    lostAt?: "code" | "long" | "me";
    refreshAnswer?: () => SsrfGuardResult;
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
                permissions:
                  over.permissions ??
                  "instagram_business_basic,instagram_business_content_publish"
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

    if (parsed.pathname === "/refresh_access_token") {
      return (
        over.refreshAnswer?.() ??
        answer(200, {
          access_token: REFRESHED,
          token_type: "bearer",
          expires_in: 5184000
        })
      );
    }

    if (parsed.pathname.endsWith("/me")) {
      return over.lostAt === "me"
        ? { ok: false, reason: "request_failed" }
        : answer(200, {
            data: [
              {
                user_id: IG_ID,
                account_type: over.accountType ?? "BUSINESS"
              }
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
        appId: "1234567890",
        appSecret: "fixture-app-secret-not-real",
        http
      })
    ],
    redirectUri: REDIRECT,
    correlationId: CORRELATION,
    store
  });

const runRefresh = (http: SocialPublishHttp) =>
  runTokenRefreshJob(roleLogin!, {
    refreshers: [createInstagramTokenRefresher({ http })],
    correlationId: CORRELATION,
    store
  });

/** A live Instagram grant, as an activated one is left; the expiry is aged by the DATABASE clock. */
async function seedLive(expiresIn = "2 days"): Promise<{
  id: string;
  accessId: string;
}> {
  const accessId = await putSecret("provider_access_token", OLD);
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, granted_scopes,
       scope_list_hash, issued_at, expires_at, access_secret_id)
    VALUES (${TENANT_A}, 'instagram', 'oauth2', 'active',
            ${getAdminSql().array(SCOPES, "text")}, 'sha256:fixture',
            now() - interval '58 days', now() + ${expiresIn}::interval,
            ${accessId})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, accessId };
}

async function seedTenant(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT_A}, 'ig1147-token', 'ig1147-token')
  `;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT_A}, 'person', 'operator') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT_A}, ${profile[0]!.id}, 'operator-ig@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${ACTOR_A}, ${TENANT_A}, ${identity[0]!.id})
  `;
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "the Instagram token path through the exchange and refresh engines",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();

      const admin = getAdminSql();
      const database = (
        (await admin`SELECT current_database() AS name`) as { name: string }[]
      )[0]!.name;

      await admin.unsafe(
        `ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`
      );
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
      await seedTenant();
    });

    test("a hand-off becomes ONE active grant holding only the long-lived token; no short-lived token, code, verifier or refresh token is in any row", async () => {
      const handoff = await seedHandoff();
      const graph = fakeInstagram();
      const summary = await runExchange(graph.http);

      expect(summary.failedTenants).toBe(0);
      expect(summary.totals).toMatchObject({
        claimed: 1,
        activated: 1,
        failed: 0,
        errors: 0
      });

      const row = await connection(handoff.connectionId);

      expect(row).toMatchObject({
        grant_state: "active",
        refresh_secret_id: null,
        pending_code_secret_id: null,
        granted_scopes: SCOPES,
        expires_far: true,
        // Issue #2010: the connection names whose token it holds, written by
        // the reviewed definer of sql/999 under the token role itself (which
        // holds no UPDATE of this column). An account may then be registered
        // against no other Instagram id.
        external_subject_id: IG_ID
      });
      expect(await secretExists(handoff.codeId)).toBe(false);
      expect(await secretExists(handoff.pkceId)).toBe(false);
      expect(await allPlaintexts()).toEqual([LONG]);

      // The code went to the provider exactly once, with no PKCE verifier.
      expect(graph.requests.filter((r) => r.body.includes(CODE))).toHaveLength(
        1
      );
      expect(graph.requests.some((r) => r.body.includes("code_verifier"))).toBe(
        false
      );

      const audit = await auditOf();

      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: "channel_accounts.connection.exchange_completed",
        severity: "info",
        resource_id: handoff.connectionId,
        attributes: { provider: "instagram", derivedConnections: 1 }
      });
      expect(JSON.stringify(audit)).not.toMatch(/IGTEST|AQ-fixture/);
    });

    test("a personal account, a grant without the publish permission and a lost answer end the hand-off with a declared code and store nothing", async () => {
      for (const [over, code] of [
        [{ accountType: "PERSONAL" }, "IG_ACCOUNT_NOT_PROFESSIONAL"],
        [
          { permissions: "instagram_business_basic" },
          "IG_PUBLISH_SCOPE_MISSING"
        ],
        [{ lostAt: "long" as const }, "IG_LONG_LIVED_ANSWER_LOST"],
        [{ lostAt: "code" as const }, "IG_CODE_EXCHANGE_ANSWER_LOST"]
      ] as const) {
        const handoff = await seedHandoff();
        const graph = fakeInstagram(over);

        await runExchange(graph.http);

        const row = await connection(handoff.connectionId);

        expect(row.grant_state, code).toBe("failed");
        expect(row.access_secret_id).toBeNull();
        expect(row.pending_code_secret_id).toBeNull();
        expect(await secretExists(handoff.codeId)).toBe(false);

        const audit = (await auditOf()).filter(
          (entry) => entry.resource_id === handoff.connectionId
        );

        expect(audit.map((entry) => entry.attributes.code)).toEqual([code]);

        // A second run never sends the burned code again.
        const again = fakeInstagram(over);

        await runExchange(again.http);

        expect(again.requests).toHaveLength(0);
      }

      expect(await allPlaintexts()).toEqual([]);
    });

    test("a refresh swaps the token in one statement: the old ciphertext is gone, the new one is stored, the expiry moves out", async () => {
      const live = await seedLive("2 days");
      const graph = fakeInstagram();
      const summary = await runRefresh(graph.http);

      expect(summary.totals).toMatchObject({ attempted: 1, refreshed: 1 });

      const row = await connection(live.id);

      expect(row).toMatchObject({
        grant_state: "active",
        refresh_secret_id: null,
        refresh_failure_count: 0,
        expires_far: true
      });
      expect(row.access_secret_id).not.toBe(live.accessId);
      expect(await secretExists(live.accessId)).toBe(false);
      expect(await allPlaintexts()).toEqual([REFRESHED]);

      // The request carried the OLD token and the documented parameters only.
      const request = graph.requests[0]!;
      const query = new URL(request.url).searchParams;

      expect(Object.fromEntries(query)).toEqual({
        grant_type: "ig_refresh_token",
        access_token: OLD
      });
      // No row carries either token.
      expect(JSON.stringify(await auditOf())).not.toMatch(/IGTEST/);
    });

    test("a revoked token (190) ends the grant at once; a plain refusal backs off and keeps it; a token far from expiry is not touched", async () => {
      const revoked = await seedLive("2 days");
      const refused = await seedLive("3 days");
      const far = await seedLive("40 days");

      // Distinguish the two by the token they carry: both carry OLD, so serve the
      // answers in the order the engine selects them (nearest expiry first).
      const queue: (() => SsrfGuardResult)[] = [
        () => ({
          ok: true,
          response: new Response(
            JSON.stringify({ error: { code: 190, message: "x" } }),
            { status: 400 }
          )
        }),
        () => ({
          ok: true,
          response: new Response(
            JSON.stringify({ error: { code: 100, message: "x" } }),
            { status: 400 }
          )
        })
      ];

      const graph = fakeInstagram({
        refreshAnswer: () => queue.shift()!()
      });
      const summary = await runRefresh(graph.http);

      expect(summary.totals).toMatchObject({
        attempted: 2,
        refreshed: 0,
        // One back-off, and one grant that ended (counted as re-authorisation).
        failed: 1,
        reauthorisationRequired: 1
      });
      expect((await connection(revoked.id)).grant_state).toBe("expired");

      const backedOff = await connection(refused.id);

      expect(backedOff).toMatchObject({
        grant_state: "active",
        refresh_failure_count: 1
      });
      expect((await connection(far.id)).refresh_failure_count).toBe(0);
      // The token that could not be refreshed is still the one stored.
      expect(await secretExists(refused.accessId)).toBe(true);

      const audit = await auditOf();
      const codes = audit.map((entry) => entry.attributes.code).sort();

      expect(codes).toEqual(["IG_REFRESH_REFUSED", "IG_REFRESH_TOKEN_INVALID"]);
      expect(JSON.stringify(audit)).not.toMatch(/IGTEST/);
    });
  }
);
