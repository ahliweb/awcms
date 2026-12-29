/**
 * Issue #2358, slice 2 (ADR-0205, sql/1111): what happens when the provider ends
 * a conversation grant, against a real PostgreSQL, the real logins of the three
 * database roles and FAKE providers (no network, no real account).
 *
 *   * a refresh that fails for good and a token the provider refuses both end
 *     the grant, and its accounts stop at once; no other account changes;
 *   * the reply job reports the token it used, so a report that crosses a
 *     refresh ends no good grant;
 *   * the token job erases the tokens of a grant that ended;
 *   * the resolver says which messages the token may answer;
 *   * an outage of two days ends no grant that has a refresh token;
 *   * the people responsible get one email per grant that ended.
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
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runAuthorizationNoticeJob } from "../../src/modules/channel-accounts/application/authorization-notice-job";
import { createChannelReplyCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-reply-credential-adapter";
import { revokeConnection } from "../../src/modules/channel-accounts/application/connection-directory";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import type { ChannelTokenRefresher } from "../../src/modules/channel-accounts/domain/channel-token-refresh";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import { runTokenExchangeJob } from "../../scripts/social-publishing-token-exchange";
import { runTokenRefreshJob } from "../../scripts/social-publishing-token-refresh";

const TENANT = "a2358002-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a2358002-0000-4000-8000-00000000000b";
const PERSON = "a2358002-0000-4000-8000-0000000000a1";
const COLLEAGUE = "a2358002-0000-4000-8000-0000000000a2";
const CORRELATION = "a2358002-0000-4000-8000-0000000000cc";
const ROLES = {
  token: "awcms_social_token",
  publisher: "awcms_social_dispatch",
  reply: "awcms_channel_reply"
} as const;
const ROLE_PASSWORD = "t2358-fixture-password";
const ENV = {
  APP_URL: "https://cms.example.test",
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const BASIC = "instagram_business_basic";
const MESSAGES = "instagram_business_manage_messages";
const COMMENTS = "instagram_business_manage_comments";
const ACCESS = "fixture-access-token-2358";
const TEMPLATE = "channel.authorization_ended";

type Tx = Bun.TransactionSQL;
type Purpose = "publishing" | "conversation";

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 31 + 7) % 251)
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
    VALUES (${TENANT}, 'ended-2358', 'ended-2358')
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

async function seedColleague(): Promise<void> {
  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Colleague') RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile!.id}, 'colleague@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${COLLEAGUE}, ${TENANT}, ${identity!.id})
  `;
}

const put = (
  purpose: "provider_access_token" | "provider_refresh_token",
  plaintext: string
) =>
  asApp((tx) =>
    store.put(tx, { tenantId: TENANT, purpose, plaintext, createdBy: null })
  );

type Seeded = {
  connectionId: string;
  accountId: string;
  secretId: string;
  refreshSecretId: string | null;
};

let sequence = 0;

/** A connected account with an active connection, straight in the tables. */
async function seedAccount(
  options: {
    purpose?: Purpose;
    capabilities?: string[];
    scopes?: string[];
    refresh?: boolean;
    expiresIn?: number;
    owner?: string | null;
  } = {}
): Promise<Seeded> {
  const admin = getAdminSql();
  const subject = `178414000000${1000 + (sequence += 1)}`;
  const { secretId } = await put("provider_access_token", ACCESS);
  const refreshSecretId = options.refresh
    ? (await put("provider_refresh_token", "fixture-refresh-token-2358"))
        .secretId
    : null;
  const [connection] = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       refresh_secret_id, external_subject_id, granted_scopes, scope_list_hash,
       connected_by, expires_at, refresh_expires_at, purpose)
    VALUES (${TENANT}, 'instagram', 'oauth2', 'active', ${secretId},
            ${refreshSecretId}, ${subject},
            ${options.scopes ?? [BASIC, MESSAGES, COMMENTS]},
            ${`sha256:${"0".repeat(64)}`}, ${PERSON},
            now() + ${options.expiresIn ?? 3600}::int * interval '1 second',
            ${refreshSecretId ? new Date(Date.now() + 30 * 86_400_000) : null},
            ${options.purpose ?? "conversation"})
    RETURNING id
  `) as { id: string }[];
  const [account] = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       connection_id, status)
    VALUES (${TENANT}, 'instagram', 'professional_account', ${subject},
            'Fixture shop', 'oauth2', ${connection!.id}, 'connected')
    RETURNING id
  `) as { id: string }[];

  for (const capability of options.capabilities ?? [
    "reply",
    "dm",
    "comments"
  ]) {
    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${TENANT}, ${account!.id}, ${capability}, 'granted',
              'app_review_reference', 'fixture-review',
              ${PROVIDER_MATRIX_VERSION}, now())
    `;
  }

  if (options.owner) {
    await admin`
      INSERT INTO awcms_channel_account_assignments
        (tenant_id, account_id, tenant_user_id, kind)
      VALUES (${TENANT}, ${account!.id}, ${options.owner}, 'owner')
    `;
  }

  return {
    connectionId: connection!.id,
    accountId: account!.id,
    secretId,
    refreshSecretId
  };
}

async function connection(id: string) {
  return (
    (await getAdminSql()`
      SELECT grant_state, access_secret_id, refresh_secret_id,
             refresh_expires_at, refresh_failure_count, refresh_lease_until,
             version, ended_notice_at
      FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as {
      grant_state: string;
      access_secret_id: string | null;
      refresh_secret_id: string | null;
      refresh_expires_at: Date | null;
      refresh_failure_count: number;
      refresh_lease_until: Date | null;
      version: number;
      ended_notice_at: Date | null;
    }[]
  )[0]!;
}

async function account(id: string) {
  return (
    (await getAdminSql()`
      SELECT a.status, a.status_reason, h.state AS health, h.reason_code
      FROM awcms_channel_accounts AS a
      LEFT JOIN awcms_channel_account_health AS h
        ON h.tenant_id = a.tenant_id AND h.account_id = a.id
      WHERE a.id = ${id}
    `) as {
      status: string;
      status_reason: string | null;
      health: string | null;
      reason_code: string | null;
    }[]
  )[0]!;
}

const ENDED = {
  status: "degraded",
  status_reason: "AUTHORIZATION_ENDED",
  health: "failing",
  reason_code: "AUTHORIZATION_ENDED"
};
const UNTOUCHED = {
  status: "connected",
  status_reason: null,
  health: null,
  reason_code: null
};

const secretExists = async (id: string) =>
  (
    (await getAdminSql()`
      SELECT 1 FROM awcms_channel_secrets WHERE id = ${id}
    `) as unknown[]
  ).length === 1;

const replies = createChannelReplyCredentialAdapter({ store, env: ENV });
const resolve = (accountId: string) =>
  asRole("reply", (tx) =>
    replies.resolveReplyCredential(tx, { tenantId: TENANT, accountId })
  );
const report = (accountId: string, credentialRef: string) =>
  asRole("reply", (tx) =>
    replies.reportReplyCredentialRejected(tx, {
      tenantId: TENANT,
      accountId,
      credentialRef
    })
  );

type Answer = Awaited<ReturnType<ChannelTokenRefresher["refresh"]>>;

const refresher = (
  answer: Answer,
  purpose: Purpose = "conversation",
  over: Partial<ChannelTokenRefresher> = {}
): ChannelTokenRefresher => ({
  provider: "instagram",
  purpose,
  allowedScopes: [BASIC, MESSAGES, COMMENTS],
  failureCodes: ["FIXTURE_INVALID_GRANT", "FIXTURE_DOWN"],
  rotatesRefreshToken: false,
  windowSeconds: 1200,
  refresh: async () => answer,
  ...over
});
const REVOKED: Answer = {
  outcome: "failed",
  code: "FIXTURE_INVALID_GRANT",
  permanent: true,
  unknown: false
};
const DOWN: Answer = {
  outcome: "failed",
  code: "FIXTURE_DOWN",
  permanent: false,
  unknown: false
};
const refresh = (...refreshers: ChannelTokenRefresher[]) =>
  runTokenRefreshJob(as("token"), {
    correlationId: CORRELATION,
    store,
    refreshers
  });
const tokenJob = () =>
  runTokenExchangeJob(as("token"), {
    exchangers: [],
    redirectUri: null,
    correlationId: CORRELATION,
    store
  });

const suite = integrationEnabled ? describe : describe.skip;

suite("#2358: the end of a conversation grant", () => {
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
    await seedTenant();
  });

  describe("the accounts stop with the grant", () => {
    test("a refresh the provider refuses for good degrades the accounts of that grant and no other", async () => {
      const ended = await seedAccount({ expiresIn: 600 });
      const healthy = await seedAccount({ expiresIn: 86_400 });
      const posts = await seedAccount({
        purpose: "publishing",
        expiresIn: 600
      });
      const summary = await refresh(
        refresher(REVOKED),
        refresher(REVOKED, "publishing")
      );

      expect(summary.totals).toMatchObject({
        reauthorisationRequired: 2,
        errors: 0
      });
      expect((await connection(ended.connectionId)).grant_state).toBe(
        "expired"
      );
      expect(await account(ended.accountId)).toEqual(ENDED);
      expect(await account(healthy.accountId)).toEqual(UNTOUCHED);
      // A publishing grant behaves as before this change.
      expect((await connection(posts.connectionId)).grant_state).toBe(
        "expired"
      );
      expect(await account(posts.accountId)).toEqual(UNTOUCHED);
      expect(await resolve(ended.accountId)).toEqual({
        ok: false,
        reason: "ACCOUNT_DEGRADED"
      });
      expect(await resolve(healthy.accountId)).toMatchObject({ ok: true });
    });

    test("an account a person had disabled keeps that status", async () => {
      const seeded = await seedAccount({ expiresIn: 600 });

      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'disabled'
        WHERE id = ${seeded.accountId}
      `;
      await refresh(refresher(REVOKED));

      expect(await account(seeded.accountId)).toMatchObject({
        status: "disabled",
        health: null
      });
    });
  });

  describe("the reply job reports a refused token", () => {
    test("the grant ends with one audit row, the account stops, and another account is never used instead", async () => {
      const refused = await seedAccount({ refresh: true });
      const healthy = await seedAccount();
      const resolved = await resolve(refused.accountId);

      expect(resolved).toMatchObject({
        ok: true,
        credentialRef: refused.secretId
      });
      expect(await report(refused.accountId, refused.secretId)).toBe("ENDED");
      expect((await connection(refused.connectionId)).grant_state).toBe(
        "expired"
      );
      expect(await account(refused.accountId)).toEqual(ENDED);
      expect(await account(healthy.accountId)).toEqual(UNTOUCHED);
      expect(await resolve(refused.accountId)).toEqual({
        ok: false,
        reason: "ACCOUNT_DEGRADED"
      });

      const audit = await getAdminSql()`
        SELECT module_key, action, resource_id, severity, attributes
        FROM awcms_audit_events WHERE tenant_id = ${TENANT}
      `;

      expect([...audit]).toEqual([
        {
          module_key: "channel_accounts",
          action: "channel_accounts.connection.authorization_ended",
          resource_id: refused.connectionId,
          severity: "warning",
          attributes: {
            provider: "instagram",
            code: "TOKEN_REFUSED",
            accountId: refused.accountId
          }
        }
      ]);
      expect(JSON.stringify(audit)).not.toContain(ACCESS);
      // Said twice, it changes nothing more.
      expect(await report(refused.accountId, refused.secretId)).toBe(
        "NOT_ACTIVE"
      );
    });

    test("a report about a token that was replaced meanwhile ends nothing", async () => {
      const seeded = await seedAccount({ expiresIn: 600 });
      const used = await resolve(seeded.accountId);

      if (!used.ok) throw new Error(used.reason);

      await refresh(
        refresher({
          outcome: "refreshed",
          accessToken: "fixture-renewed-token-2358",
          refreshToken: null,
          expiresAt: new Date(Date.now() + 86_400_000),
          grantedScopes: null
        })
      );

      expect(await report(seeded.accountId, used.credentialRef)).toBe("STALE");
      expect((await connection(seeded.connectionId)).grant_state).toBe(
        "active"
      );
      expect(await account(seeded.accountId)).toEqual(UNTOUCHED);
    });

    test("while a refresh is under way it answers REFRESHING, and never for longer than a refresh can take", async () => {
      const seeded = await seedAccount();
      const lease = (heldFor: number) => getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET refresh_lease_until = now() + interval '1 hour',
            updated_at = now() - ${heldFor}::int * interval '1 second'
        WHERE id = ${seeded.connectionId}
      `;

      await lease(10);
      expect(await report(seeded.accountId, seeded.secretId)).toBe(
        "REFRESHING"
      );
      expect(await account(seeded.accountId)).toEqual(UNTOUCHED);
      await lease(131);
      expect(await report(seeded.accountId, seeded.secretId)).toBe("ENDED");
    });

    test("it says NOT_FOUND for everything the role may not reply from", async () => {
      const posts = await seedAccount({ purpose: "publishing" });
      const mute = await seedAccount({ capabilities: ["dm", "comments"] });

      for (const seeded of [posts, mute]) {
        expect(await report(seeded.accountId, seeded.secretId)).toBe(
          "NOT_FOUND"
        );
        expect((await connection(seeded.connectionId)).grant_state).toBe(
          "active"
        );
      }

      expect(await report(crypto.randomUUID(), posts.secretId)).toBe(
        "NOT_FOUND"
      );
    });

    test("only the reply role may call it, only for the tenant of its transaction, and it has no other way to end a grant", async () => {
      const seeded = await seedAccount();
      const call = (tx: Tx, tenantId: string) => tx`
        SELECT awcms_channel_report_reply_credential_rejected(
          ${tenantId}, ${seeded.accountId}, ${seeded.secretId})
      `;

      expect(await sqlState(() => asApp((tx) => call(tx, TENANT)))).toBe(
        "42501"
      );

      for (const role of ["token", "publisher"] as const) {
        expect(
          await sqlState(() => asRole(role, (tx) => call(tx, TENANT)))
        ).toBe("42501");
      }

      expect(
        await sqlState(() => asRole("reply", (tx) => call(tx, OTHER_TENANT)))
      ).toBe("42501");
      expect(
        await sqlState(() =>
          asRole(
            "reply",
            (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET grant_state = 'expired' WHERE id = ${seeded.connectionId}
            `
          )
        )
      ).toBe("42501");
      expect((await connection(seeded.connectionId)).grant_state).toBe(
        "active"
      );
    });
  });

  describe("the tokens of a grant that ended", () => {
    test("are erased by the next token job, those of a publishing grant are kept", async () => {
      const ended = await seedAccount({ refresh: true });
      const posts = await seedAccount({ purpose: "publishing", refresh: true });
      const healthy = await seedAccount({ refresh: true });

      await report(ended.accountId, ended.secretId);
      await getAdminSql()`
        UPDATE awcms_channel_provider_connections SET grant_state = 'expired'
        WHERE id = ${posts.connectionId}
      `;

      const summary = await tokenJob();

      expect(summary.totals).toMatchObject({
        endedGrantsErased: 1,
        errors: 0
      });
      expect(await connection(ended.connectionId)).toMatchObject({
        grant_state: "expired",
        access_secret_id: null,
        refresh_secret_id: null
      });
      expect(await secretExists(ended.secretId)).toBe(false);
      expect(await secretExists(ended.refreshSecretId!)).toBe(false);

      for (const kept of [posts, healthy]) {
        expect(await secretExists(kept.secretId)).toBe(true);
        expect(await secretExists(kept.refreshSecretId!)).toBe(true);
      }

      expect((await tokenJob()).totals.endedGrantsErased).toBe(0);
    });

    test("the token role can change nothing else on a grant that ended", async () => {
      const ended = await seedAccount({ refresh: true });
      const posts = await seedAccount({ purpose: "publishing", refresh: true });
      const attempt = (set: string, id = ended.connectionId) =>
        sqlState(() =>
          asRole("token", (tx) =>
            tx.unsafe(
              `UPDATE awcms_channel_provider_connections
               SET version = version + 1, updated_at = now(), ${set}
               WHERE id = '${id}'`
            )
          )
        );

      await report(ended.accountId, ended.secretId);
      await getAdminSql()`
        UPDATE awcms_channel_provider_connections SET grant_state = 'expired'
        WHERE id = ${posts.connectionId}
      `;

      expect(
        await attempt(
          "access_secret_id = NULL, refresh_secret_id = NULL",
          posts.connectionId
        )
      ).toBe("23514");
      expect(await attempt("access_secret_id = NULL")).toBe("23514");
      expect(await attempt("grant_state = 'active'")).toBe("23514");
      expect(
        await attempt(
          "access_secret_id = NULL, refresh_secret_id = NULL, refresh_expires_at = NULL"
        )
      ).toBe("23514");
      expect(
        await attempt("access_secret_id = NULL, refresh_secret_id = NULL")
      ).toBeNull();
    });
  });

  describe("what the token may answer", () => {
    test("the resolver says messages and comments apart, from the capability and the granted scopes", async () => {
      const both = await seedAccount();
      const declined = await seedAccount({ scopes: [BASIC, COMMENTS] });
      const recorded = await seedAccount({ capabilities: ["reply", "dm"] });

      expect(await resolve(both.accountId)).toMatchObject({
        ok: true,
        answers: { dm: true, comments: true }
      });
      expect(await resolve(declined.accountId)).toMatchObject({
        ok: true,
        answers: { dm: false, comments: true }
      });
      expect(await resolve(recorded.accountId)).toMatchObject({
        ok: true,
        answers: { dm: true, comments: false }
      });
    });
  });

  describe("the refresh", () => {
    test("an outage of two days ends no grant that has a refresh token; without one the window decides", async () => {
      const kept = await seedAccount({ refresh: true, expiresIn: -3600 });
      const ended = await seedAccount({ expiresIn: 600 });

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET refresh_failure_count = 48 WHERE tenant_id = ${TENANT}
      `;
      await refresh(refresher(DOWN));

      expect(await connection(kept.connectionId)).toMatchObject({
        grant_state: "active",
        refresh_failure_count: 49
      });
      expect((await connection(ended.connectionId)).grant_state).toBe(
        "expired"
      );
    });

    test("a grant whose provider stays away for seven days ends", async () => {
      const seeded = await seedAccount({ refresh: true, expiresIn: -3600 });

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET refresh_failure_count = 167 WHERE id = ${seeded.connectionId}
      `;
      await refresh(refresher(DOWN));

      expect((await connection(seeded.connectionId)).grant_state).toBe(
        "expired"
      );
    });

    test("a replaced refresh token brings its own expiry; the expiry never moves without one", async () => {
      const seeded = await seedAccount({ refresh: true, expiresIn: 600 });
      const until = new Date(Date.now() + 90 * 86_400_000);
      const renewed = (refreshToken: string | null) =>
        refresher(
          {
            outcome: "refreshed",
            accessToken: "fixture-renewed-token-2358",
            refreshToken,
            expiresAt: new Date(Date.now() + 600_000),
            refreshExpiresAt: until,
            grantedScopes: null
          },
          "conversation",
          { rotatesRefreshToken: true }
        );
      const before = await connection(seeded.connectionId);

      await refresh(renewed(null));

      const same = await connection(seeded.connectionId);

      expect(same.access_secret_id).not.toBe(before.access_secret_id);
      expect(same.refresh_expires_at).toEqual(before.refresh_expires_at);

      await refresh(renewed("fixture-replaced-refresh-2358"));

      const moved = await connection(seeded.connectionId);

      expect(moved.refresh_secret_id).not.toBe(before.refresh_secret_id);
      expect(moved.refresh_expires_at).toEqual(until);
      expect(
        await sqlState(() =>
          asRole(
            "token",
            (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET refresh_expires_at = now() + interval '200 days',
                  version = version + 1, updated_at = now()
              WHERE id = ${seeded.connectionId}
            `
          )
        )
      ).toBe("23514");
    });

    test("a refresh token expiry outside the bounds is refused before anything is stored", async () => {
      const seeded = await seedAccount({ refresh: true, expiresIn: 600 });

      await refresh(
        refresher({
          outcome: "refreshed",
          accessToken: "fixture-renewed-token-2358",
          refreshToken: "fixture-replaced-refresh-2358",
          expiresAt: new Date(Date.now() + 600_000),
          refreshExpiresAt: new Date(Date.now() - 1000),
          grantedScopes: null
        })
      );

      expect(await connection(seeded.connectionId)).toMatchObject({
        grant_state: "active",
        access_secret_id: seeded.secretId,
        refresh_failure_count: 1
      });
    });
  });

  describe("the notice", () => {
    const seedTemplate = async () => {
      const template = DEFAULT_EMAIL_TEMPLATES.find(
        (entry) => entry.templateKey === TEMPLATE
      )!;

      await getAdminSql()`
        INSERT INTO awcms_email_templates
          (tenant_id, template_key, name, subject_template,
           text_body_template, created_by, updated_by)
        VALUES (${TENANT}, ${template.templateKey}, ${template.name},
                ${template.subjectTemplate}, ${template.textBodyTemplate},
                ${PERSON}, ${PERSON})
      `;
    };
    const notify = (options: { dryRun?: boolean } = {}) =>
      runAuthorizationNoticeJob(
        getWorkerRoleSql(),
        { notifier: createEmailWorkflowNotificationAdapter() },
        { correlationId: CORRELATION, env: ENV, ...options }
      );
    const mails = async () =>
      (await getAdminSql()`
        SELECT to_address, subject, variables FROM awcms_email_messages
        WHERE tenant_id = ${TENANT} ORDER BY to_address
      `) as {
        to_address: string;
        subject: string;
        variables: Record<string, string>;
      }[];

    beforeEach(async () => {
      await seedColleague();
      await seedTemplate();
    });

    test("the owner of the account gets one email per grant that ended, however often the job runs", async () => {
      const ended = await seedAccount({ owner: COLLEAGUE });

      await seedAccount({ owner: COLLEAGUE });
      expect(await notify()).toMatchObject({ due: 0, notified: 0 });

      await report(ended.accountId, ended.secretId);
      expect(await notify({ dryRun: true })).toMatchObject({
        due: 1,
        notified: 0
      });
      expect(await mails()).toEqual([]);
      expect(await notify()).toMatchObject({ due: 1, notified: 1 });
      await tokenJob();
      expect(await notify()).toMatchObject({ due: 0, notified: 0 });

      const sent = await mails();

      expect(sent).toHaveLength(1);
      expect(sent[0]!.to_address).toBe("colleague@example.test");
      expect(sent[0]!.subject).toContain("Fixture shop");
      expect(JSON.stringify(sent)).not.toContain(ACCESS);
      expect(
        (await connection(ended.connectionId)).ended_notice_at
      ).not.toBeNull();
    });

    test("without an owner the person who connected it is told", async () => {
      const ended = await seedAccount();

      await report(ended.accountId, ended.secretId);
      await notify();

      expect((await mails()).map((mail) => mail.to_address)).toEqual([
        "operator@example.test"
      ]);
    });

    test("two runs at the same time send one email", async () => {
      const ended = await seedAccount({ owner: COLLEAGUE });

      await report(ended.accountId, ended.secretId);
      await Promise.all([notify(), notify()]);

      expect(await mails()).toHaveLength(1);
    });

    test("nobody is told about a publishing grant, a grant a person ended, or one that ended long ago", async () => {
      const posts = await seedAccount({ purpose: "publishing" });
      const disconnected = await seedAccount();
      const old = await seedAccount();

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections SET grant_state = 'expired'
        WHERE id = ${posts.connectionId}
      `;
      await report(disconnected.accountId, disconnected.secretId);
      await asApp((tx) =>
        revokeConnection(tx, store, TENANT, disconnected.connectionId)
      );
      await report(old.accountId, old.secretId);
      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET updated_at = now() - interval '8 days'
        WHERE id = ${old.connectionId}
      `;

      expect(await notify()).toMatchObject({ due: 0, notified: 0 });
      expect(await mails()).toEqual([]);
    });

    test("a notice that could not be queued stays due", async () => {
      const ended = await seedAccount({ owner: COLLEAGUE });

      await getAdminSql()`
        DELETE FROM awcms_email_templates WHERE tenant_id = ${TENANT}
      `;
      await report(ended.accountId, ended.secretId);
      expect(await notify()).toMatchObject({
        due: 1,
        notified: 0,
        undelivered: 1
      });
      await seedTemplate();
      expect(await notify()).toMatchObject({ due: 1, notified: 1 });
      expect(await mails()).toHaveLength(1);
    });

    test("nothing happens while the module is switched off", async () => {
      const ended = await seedAccount({ owner: COLLEAGUE });

      await report(ended.accountId, ended.secretId);

      expect(
        await runAuthorizationNoticeJob(
          getWorkerRoleSql(),
          { notifier: createEmailWorkflowNotificationAdapter() },
          { correlationId: CORRELATION, env: {} as NodeJS.ProcessEnv }
        )
      ).toMatchObject({ inert: true, notified: 0 });
      expect(await mails()).toEqual([]);
    });
  });
});
