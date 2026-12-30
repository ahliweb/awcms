/**
 * Issue #2352 (ADR-0148 section 5): the web role reads a webhook signing secret
 * through `awcms_channel_webhook_secret_ciphertext` (sql/1085), and no other
 * channel credential.
 *
 *   * the function answers the ciphertext of a webhook secret of the transaction
 *     tenant, and NULL alike for every other purpose, an unknown id, a deleted
 *     row and another tenant's row;
 *   * the purpose filter of the body, the RESTRICTIVE policy of the owner role
 *     and the tenant guard each hold when the others are taken away;
 *   * since sql/1340 `awcms_app` selects no `ciphertext` from the table, and
 *     every webhook the web process receives still verifies; storing, replacing
 *     and erasing a credential still work;
 *   * `security:readiness` reports a wider read right of the web role.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";
import { createHmac } from "node:crypto";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  findChannelSecretAppReadFindings,
  probeChannelSecretAccess
} from "../../scripts/lib/channel-secret-access-readiness";
import { checkWorkerJobsReachableWithoutWorkerUrl } from "../../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { parseChannelCallbackToken } from "../../src/modules/_shared/channel-webhook-token";
import { disconnectAccount } from "../../src/modules/channel-accounts/application/account-directory";
import { channelAppWebhookAdapter } from "../../src/modules/channel-accounts/application/app-webhook-verifier";
import { defaultSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import {
  channelWebhookVerifierAdapter,
  createAppWebhookSubscription,
  createMetaWebhookSubscription,
  revokeAppWebhookSubscription
} from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import type { ChannelSecretPurpose } from "../../src/modules/channel-accounts/domain/channel-accounts-constants";
import { verifyWebhookRequest } from "../../src/modules/telegram-engagement/application/webhook-ingest";
import {
  deriveHeaderSecret,
  derivePathSecret,
  generateWebhookSeed,
  hashPathSecret
} from "../../src/modules/telegram-engagement/domain/webhook-secrets";
import { storeWebhookSeed } from "../../src/modules/telegram-engagement/infrastructure/channel-accounts-bridge";

setDefaultTimeout(60_000);

const TENANT_A = "a2352a00-0000-4000-8000-00000000000a";
const TENANT_B = "a2352a00-0000-4000-8000-00000000000b";
const READER = "awcms_channel_webhook_secret_reader";
const FN = "awcms_channel_webhook_secret_ciphertext(uuid,uuid)";
const APP_SECRET = "a1".repeat(16);
const WRONG_SECRET = "b2".repeat(16);

const OTHER_PURPOSES: readonly ChannelSecretPurpose[] = [
  "provider_access_token",
  "provider_refresh_token",
  "api_token",
  "device_key",
  "bot_token",
  "oauth_pkce_verifier",
  "oauth_authorization_code"
];

const ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true",
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 31 + 7) % 251)
  ).toString("base64")}`
};
const savedEnv: Record<string, string | undefined> = {};

type Tx = Bun.TransactionSQL;

const asApp = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const put = async (
  tenantId: string,
  purpose: ChannelSecretPurpose,
  plaintext = "fixture-value"
): Promise<string> =>
  (
    await asApp(tenantId, (tx) =>
      defaultSecretStore.put(tx, {
        tenantId,
        purpose,
        plaintext,
        createdBy: null
      })
    )
  ).secretId;

const read = async (
  tx: Bun.SQL,
  tenantId: string | null,
  secretId: string
): Promise<string | null> =>
  (
    (await tx`
      SELECT awcms_channel_webhook_secret_ciphertext(
        ${tenantId}::uuid, ${secretId}::uuid) AS ciphertext
    `) as { ciphertext: string | null }[]
  )[0]!.ciphertext;

const stored = async (secretId: string): Promise<string> =>
  (
    (await getAdminSql()`
      SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${secretId}
    `) as { ciphertext: string }[]
  )[0]!.ciphertext;

/** The SQLSTATE a statement fails with, or `null` when it succeeded. */
async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "no-sqlstate");
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }
}

class Rollback extends Error {}

/** Runs `work` as the superuser in the context of `tenantId`, and always rolls back. */
async function rolledBack(
  tenantId: string,
  work: (tx: Tx) => Promise<void>
): Promise<void> {
  try {
    await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      await work(tx);

      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

async function seedActor(tenantId: string): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'it2352') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`it2352-${crypto.randomUUID()}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

async function seedAccount(
  provider: string,
  kind: string,
  externalId: string,
  authMode: string,
  parentId: string | null = null
): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, parent_account_id)
    VALUES (${TENANT_A}, ${provider}, ${kind}, ${externalId}, 'Fixture',
            ${authMode}, 'connected', ${parentId})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const sign = (raw: Uint8Array, secret: string) =>
  `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

const encode = (body: unknown) =>
  new TextEncoder().encode(JSON.stringify(body));

const suite = integrationEnabled ? describe : describe.skip;

suite("#2352: the web role's read of a webhook secret", () => {
  let actor = "";

  beforeAll(async () => {
    for (const [name, value] of Object.entries(ENV)) {
      savedEnv[name] = process.env[name];
      process.env[name] = value;
    }

    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();

    for (const name of Object.keys(ENV)) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [TENANT_A, "it2352a"],
      [TENANT_B, "it2352b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }

    actor = await seedActor(TENANT_A);
  });

  describe("the function", () => {
    test("answers a webhook secret of the transaction tenant", async () => {
      const id = await put(TENANT_A, "webhook_signing_secret");

      expect(await asApp(TENANT_A, (tx) => read(tx, TENANT_A, id))).toBe(
        await stored(id)
      );
    });

    test("answers NULL alike for each other purpose, an unknown id, a deleted row and another tenant's row", async () => {
      const ids: string[] = [];

      for (const purpose of OTHER_PURPOSES)
        ids.push(await put(TENANT_A, purpose));

      const deleted = await put(TENANT_A, "webhook_signing_secret");

      await asApp(TENANT_A, (tx) =>
        defaultSecretStore.remove(tx, TENANT_A, deleted)
      );
      ids.push(
        deleted,
        crypto.randomUUID(),
        await put(TENANT_B, "webhook_signing_secret")
      );

      const answers = await asApp(TENANT_A, async (tx) => {
        const out: (string | null)[] = [];

        for (const id of ids) out.push(await read(tx, TENANT_A, id));

        return out;
      });

      expect(answers).toEqual(ids.map(() => null));
    });

    test("refuses a tenant that is not the transaction tenant, and a call with none", async () => {
      const id = await put(TENANT_B, "webhook_signing_secret");

      expect(
        await sqlState(() => asApp(TENANT_A, (tx) => read(tx, TENANT_B, id)))
      ).toBe("42501");
      expect(
        await sqlState(() => asApp(TENANT_A, (tx) => read(tx, null, id)))
      ).toBe("42501");
      expect(await sqlState(() => read(getAdminSql(), TENANT_B, id))).toBe(
        "42501"
      );
    });

    test("the tenant guard holds on its own, without row level security", async () => {
      const id = await put(TENANT_B, "webhook_signing_secret");
      let state: string | null = "not run";

      await rolledBack(TENANT_A, async (tx) => {
        await tx`ALTER TABLE awcms_channel_secrets DISABLE ROW LEVEL SECURITY`;
        state = await sqlState(() =>
          tx.savepoint((sp) => read(sp, TENANT_B, id))
        );
      });

      expect(state).toBe("42501");
    });

    test("the purpose filter of the body holds on its own, without the policy", async () => {
      const token = await put(TENANT_A, "provider_access_token");
      const secret = await put(TENANT_A, "webhook_signing_secret");
      const answers: (string | null)[] = [];

      await rolledBack(TENANT_A, async (tx) => {
        await tx`
          DROP POLICY awcms_channel_secrets_webhook_secret_reader_purpose
            ON awcms_channel_secrets
        `;
        answers.push(
          await read(tx, TENANT_A, token),
          await read(tx, TENANT_A, secret)
        );
      });

      expect(answers).toEqual([null, await stored(secret)]);
    });

    test("the policy holds on its own: the owner role sees webhook secrets only", async () => {
      for (const purpose of OTHER_PURPOSES) await put(TENANT_A, purpose);

      const secret = await put(TENANT_A, "webhook_signing_secret");

      await put(TENANT_B, "webhook_signing_secret");

      let visible: { id: string }[] = [];

      await rolledBack(TENANT_A, async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${READER}`);
        visible = await tx`SELECT id, ciphertext FROM awcms_channel_secrets`;
      });

      expect(visible.map((row) => row.id)).toEqual([secret]);
    });

    test("the owner role holds four columns of one table, and nobody but the web role may call the function", async () => {
      const columns = (await getAdminSql()`
        SELECT table_name || '.' || column_name || ':' || privilege_type AS held
        FROM information_schema.column_privileges
        WHERE grantee = ${READER}
        ORDER BY 1
      `) as { held: string }[];

      expect(columns.map((row) => row.held)).toEqual([
        "awcms_channel_secrets.ciphertext:SELECT",
        "awcms_channel_secrets.id:SELECT",
        "awcms_channel_secrets.purpose:SELECT",
        "awcms_channel_secrets.tenant_id:SELECT"
      ]);

      const callers = (await getAdminSql()`
        SELECT r.rolname FROM pg_roles r
        WHERE NOT r.rolsuper AND r.rolname LIKE 'awcms\\_%'
          AND has_function_privilege(r.oid, ${FN}, 'EXECUTE')
        ORDER BY 1
      `) as { rolname: string }[];

      expect(callers.map((row) => row.rolname)).toEqual(["awcms_app", READER]);
    });
  });

  describe("with the grants of sql/1340", () => {
    test("the web role cannot read a ciphertext directly", async () => {
      const id = await put(TENANT_A, "provider_access_token");
      const statements: ((tx: Tx) => Promise<unknown>)[] = [
        (tx) =>
          tx`SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${id}`,
        (tx) => tx`SELECT * FROM awcms_channel_secrets WHERE id = ${id}`,
        (tx) =>
          tx`UPDATE awcms_channel_secrets SET updated_at = now()
               WHERE id = ${id} RETURNING ciphertext`,
        (tx) =>
          tx`SELECT id FROM awcms_channel_secrets WHERE ciphertext LIKE 'v2:%'`,
        (tx) =>
          defaultSecretStore.resolve(tx, {
            tenantId: TENANT_A,
            secretId: id,
            purpose: "provider_access_token"
          })
      ];

      for (const statement of statements) {
        expect(await sqlState(() => asApp(TENANT_A, statement))).toBe("42501");
      }
    });

    test("security:readiness accepts these grants and reports a wider one", async () => {
      const admin = getAdminSql();

      expect(await findChannelSecretAppReadFindings(admin)).toEqual([]);

      await rolledBack(TENANT_A, async (tx) => {
        await tx`GRANT SELECT (ciphertext) ON awcms_channel_secrets TO awcms_app`;
        expect(await findChannelSecretAppReadFindings(tx)).toEqual([
          "awcms_app can select awcms_channel_secrets.ciphertext, which is not a reviewed column (sql/1340)"
        ]);
      });
      await rolledBack(TENANT_A, async (tx) => {
        await tx`GRANT SELECT ON awcms_channel_secrets TO awcms_app`;
        expect(await findChannelSecretAppReadFindings(tx)).toContain(
          "awcms_app holds SELECT on awcms_channel_secrets at table level (sql/1340)"
        );
      });
    });

    test("the probe reports a web role that can select a ciphertext", async () => {
      const admin = getAdminSql();
      const finding =
        "awcms_app can select a ciphertext from the table (sql/1340)";
      const clean = await probeChannelSecretAccess(admin);

      expect(clean.ran).toBe(true);
      expect(clean.findings).not.toContain(finding);

      // Committed: the probe runs on its own connection and transaction.
      await admin`GRANT SELECT (ciphertext) ON awcms_channel_secrets TO awcms_app`;

      try {
        expect((await probeChannelSecretAccess(admin)).findings).toContain(
          finding
        );
      } finally {
        await admin`REVOKE SELECT (ciphertext) ON awcms_channel_secrets FROM awcms_app`;
      }
    });

    test("jobs on the web login are reported only while channel accounts are on", async () => {
      const missing = "awcms_channel_secrets (SELECT of ciphertext)";
      const check = (workerDatabaseUrl: string) =>
        checkWorkerJobsReachableWithoutWorkerUrl({
          client: getRuntimeSql(),
          workerDatabaseUrl
        });
      const enabled = process.env.CHANNEL_ACCOUNTS_ENABLED;

      try {
        process.env.CHANNEL_ACCOUNTS_ENABLED = "true";

        const on = await check("");

        expect(on.status).toBe("fail");
        expect(on.evidence).toContain(missing);
        expect(
          (await check("postgres://worker@localhost/db")).evidence
        ).not.toContain(missing);

        process.env.CHANNEL_ACCOUNTS_ENABLED = "false";
        expect((await check("")).evidence).not.toContain(missing);
      } finally {
        process.env.CHANNEL_ACCOUNTS_ENABLED = enabled;
      }
    });

    test("an app-level webhook verifies, a wrong signature is refused, and revoking erases the secret", async () => {
      const accountId = await seedAccount(
        "facebook",
        "page",
        "235201",
        "oauth2"
      );
      const created = await asApp(TENANT_A, (tx) =>
        createAppWebhookSubscription(tx, defaultSecretStore, {
          tenantId: TENANT_A,
          actorTenantUserId: actor,
          provider: "facebook",
          accountIds: [accountId],
          appSecret: APP_SECRET,
          authorizeAccount: async () => true
        })
      );

      if (created.outcome !== "created") throw new Error(created.outcome);

      const rawBody = encode({
        object: "page",
        entry: [{ id: "235201", time: 1, messaging: [] }]
      });
      const deliver = (secret: string) =>
        asApp(TENANT_A, (tx) =>
          channelAppWebhookAdapter.verifyAppWebhook(tx, {
            tenantId: TENANT_A,
            subscriptionId: created.subscriptionId,
            token: created.callbackToken,
            provider: "facebook",
            rawBody,
            signatureHeader: sign(rawBody, secret)
          })
        );

      expect(await deliver(APP_SECRET)).toMatchObject({
        ok: true,
        items: [{ accountId }]
      });
      expect(await deliver(WRONG_SECRET)).toEqual({
        ok: false,
        reason: "SIGNATURE_INVALID"
      });

      expect(
        await asApp(TENANT_A, (tx) =>
          revokeAppWebhookSubscription(tx, defaultSecretStore, {
            tenantId: TENANT_A,
            provider: "facebook",
            id: created.subscriptionId,
            authorizeAccount: async () => true
          })
        )
      ).toEqual({ outcome: "revoked", accountIds: [accountId] });
      expect(
        await getAdminSql()`SELECT id FROM awcms_channel_secrets`
      ).toHaveLength(0);
    });

    test("a WhatsApp webhook verifies, a wrong signature is refused, and an erased secret is unavailable", async () => {
      const waba = await seedAccount(
        "whatsapp_cloud",
        "waba",
        "235271",
        "api_token"
      );
      const number = await seedAccount(
        "whatsapp_cloud",
        "waba_phone_number",
        "235272",
        "api_token",
        waba
      );
      const created = await asApp(TENANT_A, (tx) =>
        createMetaWebhookSubscription(
          tx,
          defaultSecretStore,
          TENANT_A,
          actor,
          number,
          APP_SECRET
        )
      );

      if (created.outcome !== "created") throw new Error(created.outcome);

      const parsed = parseChannelCallbackToken(created.callbackToken)!;
      const rawBody = encode({ entry: [] });
      const deliver = (secret: string) =>
        asApp(TENANT_A, (tx) =>
          channelWebhookVerifierAdapter.verifyMetaWebhook(tx, {
            tenantId: parsed.tenantId,
            subscriptionId: parsed.subscriptionId,
            token: created.callbackToken,
            rawBody,
            signatureHeader: sign(rawBody, secret)
          })
        );

      expect(await deliver(APP_SECRET)).toMatchObject({ ok: true });
      expect(await deliver(WRONG_SECRET)).toEqual({
        ok: false,
        reason: "SIGNATURE_INVALID"
      });

      // The row is gone while the subscription still names it: the answer of a
      // secret that cannot be read, and the transaction stays usable.
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
            DELETE FROM awcms_channel_secrets
            WHERE purpose = 'webhook_signing_secret'
          `;
      });
      expect(await deliver(APP_SECRET)).toEqual({
        ok: false,
        reason: "SECRET_UNAVAILABLE"
      });
    });

    test("a Telegram webhook verifies, and a wrong header is refused", async () => {
      const accountId = await seedAccount(
        "telegram",
        "bot",
        "7000023521",
        "bot_token"
      );
      const seed = generateWebhookSeed();
      const pathSecret = derivePathSecret(seed);
      const secretId = await asApp(TENANT_A, (tx) =>
        storeWebhookSeed(tx, {
          tenantId: TENANT_A,
          plaintext: seed,
          createdBy: actor
        })
      );
      const endpointId = (
        (await getAdminSql()`
            INSERT INTO awcms_telegram_engagement_endpoints
              (tenant_id, account_id, secret_id, callback_hash, state,
               provider_action, daily_send_ceiling, created_by)
            VALUES (${TENANT_A}, ${accountId}, ${secretId},
                    ${hashPathSecret(pathSecret)}, 'pending', 'set', 100, ${actor})
            RETURNING id
          `) as { id: string }[]
      )[0]!.id;

      // An endpoint is created pending; the dispatcher activates it.
      await getAdminSql()`
          UPDATE awcms_telegram_engagement_endpoints
          SET state = 'active', provider_action = NULL WHERE id = ${endpointId}
        `;

      const token = { tenantId: TENANT_A, endpointId, pathSecret };

      expect(
        await verifyWebhookRequest(
          getRuntimeSql(),
          token,
          deriveHeaderSecret(seed)
        )
      ).toMatchObject({ ok: true, endpoint: { endpointId } });
      expect(
        await verifyWebhookRequest(getRuntimeSql(), token, "x".repeat(43))
      ).toEqual({ ok: false, reason: "header_mismatch" });
    });

    test("storing, replacing and erasing a credential still work", async () => {
      const secretId = await put(TENANT_A, "bot_token", "first");
      const before = await stored(secretId);
      const replaced = await asApp(TENANT_A, (tx) =>
        defaultSecretStore.replace(tx, {
          tenantId: TENANT_A,
          secretId,
          purpose: "bot_token",
          plaintext: "second"
        })
      );

      expect(replaced).toMatchObject({ secretId, version: 2 });
      expect(await stored(secretId)).not.toBe(before);

      const accountId = await seedAccount(
        "telegram",
        "bot",
        "7000023522",
        "bot_token"
      );

      await getAdminSql()`
          UPDATE awcms_channel_accounts SET secret_id = ${secretId}
          WHERE id = ${accountId}
        `;
      expect(
        await asApp(TENANT_A, (tx) =>
          disconnectAccount(tx, defaultSecretStore, TENANT_A, actor, accountId)
        )
      ).toMatchObject({ outcome: "disconnected", credentialErased: true });
      expect(
        await getAdminSql()`SELECT id FROM awcms_channel_secrets`
      ).toHaveLength(0);
    });
  });
});
