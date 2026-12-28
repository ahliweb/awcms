/**
 * Issue #2358, slice 1 (ADR-0205): a connection has ONE purpose, `publishing` or
 * `conversation`, against a real PostgreSQL and FAKE providers (no network, no
 * real account).
 *
 *   * the purpose travels from the start to the connection, no role can change
 *     it, and a connection cannot disagree with the authorization it came from;
 *   * the publisher's database role cannot read a conversation token and the
 *     reply role cannot read a publishing token, whatever capability row exists;
 *   * a provider answer wider than the request ends a conversation grant;
 *   * a callback is bound to the session that started it;
 *   * an account becomes `connected` only when a person binds it to the
 *     connection whose token belongs to it;
 *   * a database filled BEFORE sql/1110 keeps publishing, and what the previous
 *     release still writes during a rollout stays a publishing connection.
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
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createAccount } from "../../src/modules/channel-accounts/application/account-directory";
import {
  listAccountCapabilities,
  setAccountCapability
} from "../../src/modules/channel-accounts/application/capability-directory";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelReplyCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-reply-credential-adapter";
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
import type { ChannelTokenExchanger } from "../../src/modules/channel-accounts/domain/channel-token-exchange";
import type { ChannelTokenRefresher } from "../../src/modules/channel-accounts/domain/channel-token-refresh";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { runTokenExchangeJob } from "../../scripts/social-publishing-token-exchange";
import { runTokenRefreshJob } from "../../scripts/social-publishing-token-refresh";

const TENANT = "a2358001-0000-4000-8000-00000000000a";
const PERSON = "a2358001-0000-4000-8000-0000000000a1";
const SESSION = "a2358001-0000-4000-8000-0000000000c1";
const OTHER_SESSION = "a2358001-0000-4000-8000-0000000000c2";
const CORRELATION = "a2358001-0000-4000-8000-0000000000cc";
const MIGRATION = "sql/1110_awcms_channel_connection_purpose.sql";
const ROLES = {
  token: "awcms_social_token",
  publisher: "awcms_social_dispatch",
  reply: "awcms_channel_reply"
} as const;
const ROLE_PASSWORD = "t2358-fixture-password";
const APP_URL = "https://cms.example.test";
const CALLBACK = `${APP_URL}/api/v1/channel-accounts/connections/oauth/callback`;
const ENV = {
  APP_URL,
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const BASIC = "instagram_business_basic";
const PUBLISH = "instagram_business_content_publish";
const MESSAGES = "instagram_business_manage_messages";
const COMMENTS = "instagram_business_manage_comments";
const SUBJECT = "17841400000000358";
const ACCESS = "fixture-access-token-2358";

type Tx = Bun.TransactionSQL;
type Purpose = "publishing" | "conversation";

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 29 + 5) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);
const logins = new Map<keyof typeof ROLES, Bun.SQL>();
const as = (role: keyof typeof ROLES) => logins.get(role)!;

const asApp = <T>(work: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), TENANT, work);
const asRole = <T>(role: keyof typeof ROLES, work: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(as(role), TENANT, work);

/** The SQLSTATE a statement fails with, or `null` when it succeeded. */
async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "error");
  }
}

async function seedTenant(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'purpose-2358', 'purpose-2358')
  `;

  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Operator') RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile!.id}, 'operator@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${PERSON}, ${TENANT}, ${identity!.id})
  `;
}

const authorizationUrl = (input: { state: string }) =>
  `https://provider.example.test/authorize?state=${encodeURIComponent(input.state)}`;

/** The fake connector of the second purpose. */
const registerConversationAdapter = () =>
  registerChannelOAuthAdapter({
    provider: "instagram",
    purpose: "conversation",
    supportsPkce: false,
    permittedScopes: [BASIC, MESSAGES, COMMENTS],
    requiredScopes: [BASIC],
    buildAuthorizationUrl: authorizationUrl
  });

const start = (
  purpose: Purpose,
  scopes: string[],
  options: { sessionId?: string; provider?: string } = {}
) =>
  asApp((tx) =>
    startOAuthGrant(
      tx,
      store,
      TENANT,
      { tenantUserId: PERSON, sessionId: options.sessionId ?? SESSION },
      {
        provider: options.provider ?? "instagram",
        purpose,
        scopes,
        businessScope: null
      },
      new Date(),
      ENV
    )
  );

const finish = (state: string, sessionId = SESSION) =>
  asApp((tx) =>
    completeOAuthCallback(
      tx,
      store,
      TENANT,
      { tenantUserId: PERSON, sessionId },
      { stateParam: state, code: "fixture-code", providerError: false },
      new Date(),
      ENV
    )
  );

async function handOff(
  purpose: Purpose,
  scopes: string[],
  provider = "instagram"
): Promise<string> {
  const started = await start(purpose, scopes, { provider });

  if (started.outcome !== "started") throw new Error(JSON.stringify(started));

  const handed = await finish(
    new URL(started.authorizationUrl).searchParams.get("state")!
  );

  if (handed.outcome !== "handed_off") throw new Error(JSON.stringify(handed));

  return handed.connectionId;
}

/** A fake provider: it answers `reported`, whatever was asked. */
function exchanger(
  purpose: Purpose | undefined,
  reported: string[],
  provider = "instagram"
): ChannelTokenExchanger & { calls: string[][] } {
  const calls: string[][] = [];

  return {
    provider,
    ...(purpose ? { purpose } : {}),
    failureCodes: ["FIXTURE_REFUSED"],
    calls,
    async exchange(input) {
      calls.push([...input.requestedScopes]);

      return provider === "facebook"
        ? {
            outcome: "subjects",
            subjects: [
              {
                externalSubjectId: "100358",
                accessToken: ACCESS,
                expiresAt: null
              }
            ],
            grantedScopes: reported
          }
        : {
            outcome: "grant",
            accessToken: ACCESS,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 3600_000),
            refreshExpiresAt: null,
            grantedScopes: reported,
            externalSubjectId: SUBJECT
          };
    }
  };
}

const exchange = (...exchangers: ChannelTokenExchanger[]) =>
  runTokenExchangeJob(as("token"), {
    exchangers,
    redirectUri: CALLBACK,
    correlationId: CORRELATION,
    store
  });

type Connection = {
  id: string;
  purpose: Purpose;
  grant_state: string;
  granted_scopes: string[];
  access_secret_id: string | null;
};

async function connection(id: string): Promise<Connection> {
  return (
    (await getAdminSql()`
      SELECT id, purpose, grant_state, granted_scopes, access_secret_id
      FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as Connection[]
  )[0]!;
}

async function failureCodeOf(id: string): Promise<string | undefined> {
  return (
    (await getAdminSql()`
      SELECT attributes->>'code' AS code FROM awcms_audit_events
      WHERE resource_id = ${id}
        AND action = 'channel_accounts.connection.exchange_failed'
    `) as { code: string }[]
  )[0]?.code;
}

/** An active connection of `purpose` with a readable token, straight in the tables. */
async function seedConnection(
  purpose: Purpose | "default",
  options: {
    provider?: string;
    subject?: string | null;
    scopes?: string[];
    expiresIn?: number;
  } = {}
): Promise<{ id: string; secretId: string }> {
  const admin = getAdminSql();
  const provider = options.provider ?? "instagram";
  const { secretId } = await asApp((tx) =>
    store.put(tx, {
      tenantId: TENANT,
      purpose: "provider_access_token",
      plaintext: ACCESS,
      createdBy: null
    })
  );
  const scopes = options.scopes ?? [];
  const [row] = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       external_subject_id, granted_scopes, scope_list_hash, connected_by,
       expires_at, purpose)
    VALUES (${TENANT}, ${provider}, 'oauth2', 'active', ${secretId},
            ${options.subject === undefined ? SUBJECT : options.subject},
            ${scopes}, ${`sha256:${"0".repeat(64)}`}, ${PERSON},
            now() + ${options.expiresIn ?? 3600}::int * interval '1 second',
            ${purpose === "default" ? admin`DEFAULT` : admin`${purpose}`})
    RETURNING id
  `) as { id: string }[];

  return { id: row!.id, secretId };
}

async function seedAccount(
  connectionId: string,
  capabilities: string[],
  options: { provider?: string; kind?: string; status?: string } = {}
): Promise<string> {
  const admin = getAdminSql();
  const [row] = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       connection_id, status)
    VALUES (${TENANT}, ${options.provider ?? "instagram"},
            ${options.kind ?? "professional_account"},
            ${String(Math.floor(Math.random() * 1e12) + 1)}, 'Fixture',
            'oauth2', ${connectionId}, ${options.status ?? "connected"})
    RETURNING id
  `) as { id: string }[];

  for (const capability of capabilities) {
    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${TENANT}, ${row!.id}, ${capability}, 'granted',
              'app_review_reference', 'fixture-review',
              ${PROVIDER_MATRIX_VERSION}, now())
    `;
  }

  return row!.id;
}

const register = (
  connectionId: string,
  over: Partial<Parameters<typeof createAccount>[3]> = {}
) =>
  asApp((tx) =>
    createAccount(tx, TENANT, PERSON, {
      provider: "instagram",
      accountKind: "professional_account",
      authMode: "oauth2",
      externalId: SUBJECT,
      displayName: "Fixture",
      connectionId,
      parentAccountId: null,
      businessScope: null,
      ...over
    })
  );

const visibleSecrets = async (role: keyof typeof ROLES): Promise<string[]> =>
  (
    (await asRole(role, (tx) => tx`SELECT id FROM awcms_channel_secrets`)) as {
      id: string;
    }[]
  ).map((row) => row.id);

const suite = integrationEnabled ? describe : describe.skip;

suite("#2358: the purpose of a channel connection", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;

    for (const [key, role] of Object.entries(ROLES)) {
      await admin.unsafe(
        `ALTER ROLE ${role} LOGIN PASSWORD '${ROLE_PASSWORD}'`
      );

      const url = new URL(process.env.DATABASE_URL!);

      url.username = role;
      url.password = ROLE_PASSWORD;
      url.pathname = `/${database}`;
      logins.set(
        key as keyof typeof ROLES,
        new Bun.SQL(url.toString(), { max: 2 })
      );
    }
  });

  afterAll(async () => {
    for (const login of logins.values()) await login.close({ timeout: 1 });

    logins.clear();

    for (const role of Object.values(ROLES)) {
      await getAdminSql().unsafe(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`);
    }

    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    clearChannelOAuthAdaptersForTests();

    for (const provider of ["instagram", "facebook"]) {
      registerChannelOAuthAdapter({
        provider,
        supportsPkce: false,
        buildAuthorizationUrl: authorizationUrl
      });
    }

    await seedTenant();
  });

  afterEach(() => clearChannelOAuthAdaptersForTests());

  describe("the authorization", () => {
    beforeEach(registerConversationAdapter);

    test("the purpose and the exact scopes are stored at the start and copied to the connection; each job hand-off meets the exchanger of its purpose", async () => {
      const conversation = await handOff("conversation", [BASIC, COMMENTS]);
      const publishing = await handOff("publishing", [BASIC, PUBLISH]);
      const states = await getAdminSql()`
        SELECT purpose, requested_scopes FROM awcms_channel_oauth_states
        ORDER BY purpose
      `;

      expect([...states]).toEqual([
        { purpose: "conversation", requested_scopes: [BASIC, COMMENTS] },
        { purpose: "publishing", requested_scopes: [BASIC, PUBLISH] }
      ]);

      const talks = exchanger("conversation", [BASIC, COMMENTS]);
      const posts = exchanger(undefined, [BASIC, PUBLISH]);
      const summary = await exchange(posts, talks);

      expect(summary.totals).toMatchObject({ activated: 2, errors: 0 });
      expect(talks.calls).toEqual([[BASIC, COMMENTS]]);
      expect(posts.calls).toEqual([[BASIC, PUBLISH]]);
      expect(await connection(conversation)).toMatchObject({
        purpose: "conversation",
        grant_state: "active",
        granted_scopes: [BASIC, COMMENTS]
      });
      expect(await connection(publishing)).toMatchObject({
        purpose: "publishing",
        grant_state: "active"
      });
    });

    test("a hand-off whose purpose has no exchanger is left alone, not given to the other one", async () => {
      const id = await handOff("conversation", [BASIC, COMMENTS]);
      const posts = exchanger(undefined, [BASIC, PUBLISH]);

      expect((await exchange(posts)).totals.claimed).toBe(0);
      expect(posts.calls).toEqual([]);
      expect((await connection(id)).grant_state).toBe("pending");
    });

    test("a scope of the other purpose is refused before anything is written", async () => {
      for (const [purpose, scopes] of [
        ["conversation", [BASIC, COMMENTS, PUBLISH]],
        ["publishing", [BASIC, PUBLISH, MESSAGES]]
      ] as [Purpose, string[]][]) {
        expect(await start(purpose, scopes), purpose).toEqual({
          outcome: "refused",
          code: "SCOPES_NOT_PERMITTED"
        });
      }

      expect(
        await start("conversation", ["pages_messaging"], {
          provider: "facebook"
        })
      ).toEqual({ outcome: "refused", code: "PROVIDER_ADAPTER_UNAVAILABLE" });
      expect([
        ...(await getAdminSql()`SELECT 1 FROM awcms_channel_oauth_states`)
      ]).toHaveLength(0);
    });

    test("a wider provider answer ends a conversation grant and stores no token", async () => {
      const id = await handOff("conversation", [BASIC, COMMENTS]);
      const summary = await exchange(
        exchanger("conversation", [BASIC, COMMENTS, PUBLISH])
      );

      expect(summary.totals).toMatchObject({ activated: 0, failed: 1 });
      expect(await connection(id)).toMatchObject({
        grant_state: "failed",
        access_secret_id: null
      });
      expect(await failureCodeOf(id)).toBe("EXCHANGE_SCOPE_WIDER");
      expect([
        ...(await getAdminSql()`SELECT 1 FROM awcms_channel_secrets`)
      ]).toHaveLength(0);
    });

    test("a publishing grant ends when the answer could read or answer people, and is trimmed otherwise", async () => {
      const wide = await handOff("publishing", [BASIC, PUBLISH]);

      await exchange(exchanger(undefined, [BASIC, PUBLISH, MESSAGES]));
      expect((await connection(wide)).grant_state).toBe("failed");
      expect(await failureCodeOf(wide)).toBe("EXCHANGE_SCOPE_WIDER");

      const trimmed = await handOff("publishing", [BASIC, PUBLISH]);

      await exchange(exchanger(undefined, [BASIC, PUBLISH, "another_scope"]));
      expect(await connection(trimmed)).toMatchObject({
        grant_state: "active",
        granted_scopes: [BASIC, PUBLISH]
      });

      // The same rule where the grant becomes one connection per Page.
      const page = await handOff(
        "publishing",
        ["pages_manage_posts"],
        "facebook"
      );

      await exchange(
        exchanger(
          undefined,
          ["pages_manage_posts", "pages_messaging"],
          "facebook"
        )
      );
      expect((await connection(page)).grant_state).toBe("failed");
      expect(await failureCodeOf(page)).toBe("EXCHANGE_SCOPE_WIDER");
    });

    test("the refresh job renews a connection with the refresher of its purpose only", async () => {
      const talks = await seedConnection("conversation", {
        scopes: [BASIC, COMMENTS],
        expiresIn: 600
      });
      const posts = await seedConnection("publishing", {
        subject: "17841400000000359",
        scopes: [BASIC, PUBLISH],
        expiresIn: 600
      });
      const seen: string[] = [];
      const refresher = (
        purpose: Purpose | undefined,
        allowedScopes: string[]
      ): ChannelTokenRefresher => ({
        provider: "instagram",
        ...(purpose ? { purpose } : {}),
        allowedScopes,
        failureCodes: ["FIXTURE_REFUSED"],
        rotatesRefreshToken: false,
        windowSeconds: 1200,
        async refresh(input) {
          seen.push(`${purpose ?? "publishing"}:${input.connectionId}`);

          return {
            outcome: "refreshed",
            accessToken: `fixture-renewed-${purpose ?? "publishing"}`,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 86_400_000),
            grantedScopes: null
          };
        }
      });
      const options = { correlationId: CORRELATION, store };

      await runTokenRefreshJob(as("token"), {
        ...options,
        refreshers: [refresher(undefined, [BASIC, PUBLISH])]
      });
      expect(seen).toEqual([`publishing:${posts.id}`]);

      await runTokenRefreshJob(as("token"), {
        ...options,
        refreshers: [
          refresher(undefined, [BASIC, PUBLISH]),
          refresher("conversation", [BASIC, COMMENTS])
        ]
      });
      expect(seen).toEqual([
        `publishing:${posts.id}`,
        `conversation:${talks.id}`
      ]);
      expect((await connection(talks.id)).grant_state).toBe("active");
    });
  });

  describe("the session that started it", () => {
    const stateOf = async (sessionId?: string) => {
      const started = await start("publishing", [BASIC, PUBLISH], {
        sessionId
      });

      if (started.outcome !== "started") throw new Error("not started");

      return new URL(started.authorizationUrl).searchParams.get("state")!;
    };
    const invalid = { outcome: "refused", code: "STATE_INVALID" } as const;

    test("another session of the SAME person is refused, and the state still works for the first", async () => {
      const state = await stateOf();

      expect(await finish(state, OTHER_SESSION)).toEqual(invalid);
      expect((await finish(state)).outcome).toBe("handed_off");
      expect(await finish(state)).toEqual(invalid);
    });

    test("a state that was open while sql/1110 ran names no session and is refused", async () => {
      const state = await stateOf();

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_channel_oauth_states SET initiated_session_id = NULL
        `;
      });

      expect(await finish(state)).toEqual(invalid);
      expect([
        ...(await getAdminSql()`
          SELECT 1 FROM awcms_channel_provider_connections
        `)
      ]).toHaveLength(0);
    });
  });

  describe("the database holds the purpose", () => {
    test("no role changes a purpose or the session of a state, the table owner included", async () => {
      registerConversationAdapter();

      const id = await handOff("conversation", [BASIC, COMMENTS]);
      const admin = getAdminSql();

      for (const run of [
        () => admin`
          UPDATE awcms_channel_provider_connections SET purpose = 'publishing'
          WHERE id = ${id}`,
        () => admin`
          UPDATE awcms_channel_oauth_states SET purpose = 'publishing'`,
        () => admin`
          UPDATE awcms_channel_oauth_states
          SET initiated_session_id = ${OTHER_SESSION}`,
        () => admin`
          UPDATE awcms_channel_oauth_states SET initiated_session_id = NULL`,
        () =>
          asApp(
            (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET purpose = 'publishing' WHERE id = ${id}`
          )
      ]) {
        expect(await sqlState(async () => await run())).toBe("23514");
      }

      // The token role holds no UPDATE of the column at all.
      expect(
        await sqlState(() =>
          asRole(
            "token",
            (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET purpose = 'publishing' WHERE id = ${id}`
          )
        )
      ).toBe("42501");
      expect((await connection(id)).purpose).toBe("conversation");
    });

    test("a connection cannot name another purpose than the authorization it came from, whoever writes it", async () => {
      registerConversationAdapter();
      await handOff("conversation", [BASIC, COMMENTS]);

      const [state] = (await getAdminSql()`
        SELECT id FROM awcms_channel_oauth_states
      `) as { id: string }[];
      const insert = (tx: Bun.SQL, purpose: Purpose | null) =>
        purpose
          ? tx`
              INSERT INTO awcms_channel_provider_connections
                (tenant_id, provider, auth_mode, oauth_state_id, purpose)
              VALUES (${TENANT}, 'instagram', 'oauth2', ${state!.id},
                      ${purpose})`
          : tx`
              INSERT INTO awcms_channel_provider_connections
                (tenant_id, provider, auth_mode, oauth_state_id)
              VALUES (${TENANT}, 'instagram', 'oauth2', ${state!.id})`;

      expect(
        await sqlState(() => asApp((tx) => insert(tx, "publishing")))
      ).toBe("23514");
      // What the previous release writes for a conversation state it does not know.
      expect(await sqlState(() => asApp((tx) => insert(tx, null)))).toBe(
        "23514"
      );
      expect(
        await sqlState(async () => await insert(getAdminSql(), "publishing"))
      ).toBe("23514");
      expect(
        await sqlState(() => asApp((tx) => insert(tx, "conversation")))
      ).toBeNull();
      expect(
        await sqlState(
          async () =>
            await getAdminSql()`
              INSERT INTO awcms_channel_provider_connections
                (tenant_id, provider, auth_mode, purpose)
              VALUES (${TENANT}, 'instagram', 'oauth2', 'both')`
        )
      ).toBe("23514");
    });

    test("the publisher reads publishing tokens only and the reply role conversation tokens only, with every capability forced to granted", async () => {
      const posts = await seedConnection("publishing");
      const talks = await seedConnection("conversation", {
        subject: "17841400000000359",
        scopes: [BASIC, MESSAGES, COMMENTS]
      });

      for (const id of [posts.id, talks.id]) {
        await seedAccount(id, ["publish", "reply", "dm", "comments"]);
      }

      expect(await visibleSecrets("publisher")).toEqual([posts.secretId]);
      expect(await visibleSecrets("reply")).toEqual([talks.secretId]);
    });

    test("the resolvers of both roles say so too, without a token", async () => {
      const posts = await seedConnection("publishing");
      const talks = await seedConnection("conversation", {
        subject: "17841400000000359",
        scopes: [BASIC, COMMENTS]
      });
      const declined = await seedConnection("conversation", {
        subject: "17841400000000360",
        scopes: [BASIC]
      });
      const both = ["publish", "reply"];
      const posting = await seedAccount(posts.id, both);
      const talking = await seedAccount(talks.id, both);
      const silent = await seedAccount(declined.id, both);
      const reply = (accountId: string) =>
        asRole("reply", (tx) =>
          createChannelReplyCredentialAdapter({
            store,
            env: ENV
          }).resolveReplyCredential(tx, { tenantId: TENANT, accountId })
        );
      const publish = (accountId: string) =>
        asRole("publisher", (tx) =>
          createChannelAccountPortAdapter({ env: ENV }).resolvePublisher(tx, {
            tenantId: TENANT,
            accountId
          })
        );

      expect(await reply(talking)).toMatchObject({
        ok: true,
        credential: ACCESS
      });
      expect(await reply(posting)).toEqual({
        ok: false,
        reason: "CAPABILITY_DENIED"
      });
      // `reply` was recorded, the person declined both permissions.
      expect(await reply(silent)).toEqual({
        ok: false,
        reason: "CAPABILITY_DENIED"
      });
      expect(await publish(posting)).toMatchObject({ usable: true });
      expect(await publish(talking)).toMatchObject({
        usable: false,
        reason: "CAPABILITY_DENIED"
      });
    });
  });

  describe("a capability of a conversation connection", () => {
    const grant = (
      accountId: string,
      capability: "dm" | "comments" | "reply" | "publish",
      evidenceKind: "scope_list_hash" | "app_review_reference"
    ) =>
      asApp((tx) =>
        setAccountCapability(tx, TENANT, PERSON, accountId, capability, {
          state: "granted",
          evidenceKind,
          evidenceRef: "typed-by-a-person"
        })
      );

    test("is recorded only for scopes the person granted, and the scope evidence is the connection's own", async () => {
      const talks = await seedConnection("conversation", {
        scopes: [BASIC, COMMENTS]
      });
      const id = await seedAccount(talks.id, []);

      expect(await grant(id, "comments", "scope_list_hash")).toMatchObject({
        outcome: "recorded",
        capability: {
          evidenceRef: `sha256:${"0".repeat(64)}`,
          effective: { allowed: true }
        }
      });
      expect(await grant(id, "reply", "app_review_reference")).toMatchObject({
        outcome: "recorded",
        capability: { evidenceRef: "typed-by-a-person" }
      });

      for (const capability of ["dm", "publish"] as const) {
        expect(
          await grant(id, capability, "app_review_reference"),
          capability
        ).toEqual({ outcome: "refused", code: "SCOPE_NOT_GRANTED" });
      }

      const stored = await getAdminSql()`
        SELECT capability FROM awcms_channel_account_capabilities
        ORDER BY capability
      `;

      expect([...stored]).toEqual([
        { capability: "comments" },
        { capability: "reply" }
      ]);
    });

    test("recorded in another way, it is still refused at each use", async () => {
      const talks = await seedConnection("conversation", {
        scopes: [BASIC, COMMENTS]
      });
      const id = await seedAccount(talks.id, ["dm", "comments"]);
      const views = await asApp((tx) =>
        listAccountCapabilities(tx, TENANT, id)
      );
      const effective = Object.fromEntries(
        views!.map((view) => [view.capability, view.effective])
      );

      expect(effective.comments).toEqual({ allowed: true });
      expect(effective.dm).toEqual({
        allowed: false,
        code: "SCOPE_NOT_GRANTED"
      });
    });

    test("cannot be recorded on a publishing connection", async () => {
      const posts = await seedConnection("publishing");
      const id = await seedAccount(posts.id, []);

      expect(await grant(id, "comments", "app_review_reference")).toEqual({
        outcome: "refused",
        code: "SCOPE_NOT_GRANTED"
      });
      expect(await grant(id, "publish", "app_review_reference")).toMatchObject({
        outcome: "recorded"
      });
    });
  });

  describe("an account is connected by the person who binds it", () => {
    test("registering the account the token belongs to connects it, for either purpose", async () => {
      for (const [purpose, subject] of [
        ["publishing", SUBJECT],
        ["conversation", "17841400000000359"]
      ] as const) {
        const bound = await seedConnection(purpose, { subject });
        const result = await register(bound.id, { externalId: subject });

        expect(result, purpose).toMatchObject({
          outcome: "created",
          account: { status: "connected", statusReason: null }
        });

        if (result.outcome !== "created") return;

        const health = await getAdminSql()`
          SELECT state, reason_code FROM awcms_channel_account_health
          WHERE account_id = ${result.account.id}
        `;

        expect([...health]).toEqual([
          { state: "ok", reason_code: "SUBJECT_VERIFIED" }
        ]);
      }
    });

    test("a connection without a subject leaves a publishing account pending and binds no conversation account", async () => {
      const posts = await seedConnection("publishing", { subject: null });
      const talks = await seedConnection("conversation", { subject: null });

      expect(await register(posts.id)).toMatchObject({
        outcome: "created",
        account: { status: "pending" }
      });
      expect(
        await register(talks.id, { externalId: "17841400000000359" })
      ).toEqual({ outcome: "refused", code: "CONNECTION_MISMATCH" });
    });

    test("another account than the token's is refused for either purpose", async () => {
      for (const purpose of ["publishing", "conversation"] as const) {
        const bound = await seedConnection(purpose, {
          subject: purpose === "publishing" ? SUBJECT : "17841400000000359"
        });

        expect(
          await register(bound.id, { externalId: "17841400000000999" }),
          purpose
        ).toEqual({ outcome: "refused", code: "CONNECTION_MISMATCH" });
      }
    });

    test("TikTok: a conversation connection takes a business account only, a publishing one a creator account only", async () => {
      const cases: [Purpose, string, boolean][] = [
        ["conversation", "business_account", true],
        ["conversation", "creator_account", false],
        ["publishing", "creator_account", true],
        ["publishing", "business_account", false]
      ];

      for (const [index, [purpose, accountKind, allowed]] of cases.entries()) {
        const subject = `tt-${index}`;
        const bound = await seedConnection(purpose, {
          provider: "tiktok",
          subject
        });
        const result = await register(bound.id, {
          provider: "tiktok",
          accountKind,
          externalId: subject
        });

        expect(result.outcome, `${purpose} ${accountKind}`).toBe(
          allowed ? "created" : "refused"
        );

        if (result.outcome === "refused") {
          expect(result.code).toBe("CONNECTION_MISMATCH");
        }
      }
    });
  });

  describe("the upgrade", () => {
    class Rollback extends Error {}

    test("a table filled before sql/1110 becomes publishing, stays usable for the publisher and unread by the reply role", async () => {
      const migration = await Bun.file(MIGRATION).text();
      const old = await seedConnection("default");
      const posting = await seedAccount(old.id, ["publish", "reply"]);
      const pending = await seedAccount(old.id, ["publish"], {
        status: "pending"
      });
      let after: Record<string, unknown> = {};

      await getAdminSql()
        .begin(async (tx) => {
          // The schema as the release before left it: no column, no policy that
          // names one. Everything is rolled back.
          await tx.unsafe(`
            ALTER TABLE awcms_channel_provider_connections
              DROP COLUMN purpose CASCADE;
            ALTER TABLE awcms_channel_oauth_states
              DROP COLUMN purpose CASCADE,
              DROP COLUMN initiated_session_id CASCADE;
          `);
          await tx.unsafe(migration);

          const count = async (role: string) => {
            await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
            await tx.unsafe(`SET LOCAL ROLE ${role}`);

            const rows = (await tx`
              SELECT id FROM awcms_channel_secrets
            `) as { id: string }[];

            await tx`RESET ROLE`;

            return rows.map((row) => row.id);
          };

          after = {
            purposes: [
              ...((await tx`
                SELECT DISTINCT purpose FROM awcms_channel_provider_connections
              `) as { purpose: string }[])
            ],
            publisher: await count(ROLES.publisher),
            reply: await count(ROLES.reply),
            statuses: Object.fromEntries(
              (
                (await tx`
                  SELECT id, status FROM awcms_channel_accounts
                `) as { id: string; status: string }[]
              ).map((row) => [row.id, row.status])
            )
          };
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });

      expect(after).toEqual({
        purposes: [{ purpose: "publishing" }],
        publisher: [old.secretId],
        reply: [],
        // The migration connects nobody: that is a person's act.
        statuses: { [posting]: "connected", [pending]: "pending" }
      });
    });

    test("what the previous release still writes between the migration and the new code is a publishing connection", async () => {
      // Its start and callback: no purpose, no session.
      const statements = (tx: Bun.SQL) => tx`
        WITH state AS (
          INSERT INTO awcms_channel_oauth_states
            (tenant_id, provider, state_hash, initiated_by, redirect_uri_hash,
             requested_scopes, expires_at)
          VALUES (${TENANT}, 'facebook', ${`sha256:${"a".repeat(64)}`},
                  ${PERSON}, ${`sha256:${"b".repeat(64)}`},
                  ${["pages_manage_posts"]}, now() + interval '10 minutes')
          RETURNING id
        ) SELECT id FROM state`;
      const [state] = (await asApp(statements)) as { id: string }[];
      const [handed] = (await asApp(
        (tx) => tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, oauth_state_id,
             connected_by)
          VALUES (${TENANT}, 'facebook', 'oauth2', 'pending', ${state!.id},
                  ${PERSON})
          RETURNING id`
      )) as { id: string }[];
      // Its token job, on the token role: one connection per Page.
      const page = await asRole("token", async (tx) => {
        const { secretId } = await store.put(tx, {
          tenantId: TENANT,
          purpose: "provider_access_token",
          plaintext: ACCESS,
          createdBy: null
        });
        const scopes = ["pages_manage_posts"];
        const hash = `sha256:${new Bun.CryptoHasher("sha256").update(scopes.join(" ")).digest("hex")}`;
        const [row] = (await tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, granted_scopes,
             scope_list_hash, issued_at, access_secret_id, oauth_state_id,
             connected_by, external_subject_id)
          VALUES (${TENANT}, 'facebook', 'oauth2', 'active', ${scopes},
                  ${hash}, now(), ${secretId}, ${state!.id}, ${PERSON},
                  '100358')
          RETURNING id
        `) as { id: string }[];

        return row!.id;
      });

      expect((await connection(handed!.id)).purpose).toBe("publishing");
      expect((await connection(page)).purpose).toBe("publishing");
      await seedAccount(page, ["publish"], {
        provider: "facebook",
        kind: "page"
      });
      expect(await visibleSecrets("publisher")).toHaveLength(1);
      expect(await visibleSecrets("reply")).toEqual([]);
    });
  });
});
