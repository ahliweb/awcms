/**
 * Issue #2332 (ADR-0148 I9, ADR-0150 N2): app-level webhooks of Facebook Pages,
 * Instagram and TikTok, against PostgreSQL as `awcms_app`, with the real
 * directory, the real key-ring store and the real verifier.
 *
 * The signatures follow the providers' documentation; no real app, account or
 * delivery is involved.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import { createHash, createHmac } from "node:crypto";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { parseChannelCallbackToken } from "../../src/modules/_shared/channel-webhook-token";
import {
  deleteAccount,
  disconnectAccount,
  releaseHeldAccount
} from "../../src/modules/channel-accounts/application/account-directory";
import { createChannelAppWebhookAdapter } from "../../src/modules/channel-accounts/application/app-webhook-verifier";
import { revokeConnection } from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  createWebhookSecretStore
} from "../../src/modules/channel-accounts/application/secret-store";
import {
  createAppWebhookSubscription,
  createChannelWebhookVerifierAdapter,
  createMetaWebhookSubscription,
  issueWebhookSubscription,
  listAppWebhookSubscriptions,
  listWebhookSubscriptions,
  revokeAppWebhookSubscription,
  revokeWebhookSubscription,
  type CreateAppWebhookSubscriptionInput
} from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";

const TENANT_A = "a2332a00-0000-4000-8000-00000000000a";
const TENANT_B = "a2332a00-0000-4000-8000-00000000000b";
const SECRET = "a1".repeat(16);
const OTHER_SECRET = "b2".repeat(16);
const NOW = new Date("2026-12-26T05:00:00.000Z");
const NOW_SECONDS = NOW.getTime() / 1000;
const ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 29 + 5) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);
const webhookStore = createWebhookSecretStore(() => ring);
const adapter = createChannelAppWebhookAdapter({
  store: webhookStore,
  env: ENV
});

type Tx = Bun.TransactionSQL;
type Provider = "facebook" | "instagram" | "tiktok";

const KINDS: Record<string, string> = {
  facebook: "page",
  instagram: "professional_account",
  tiktok: "business_account"
};

const asApp = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, fn);

let actors: Record<string, string> = {};
let sequence = 5000;

async function seedActor(tenantId: string): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'it2332') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`it2332-${crypto.randomUUID()}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

type Account = { id: string; externalId: string };

async function seedAccount(
  options: {
    tenantId?: string;
    provider?: string;
    kind?: string;
    status?: string;
    connectionId?: string | null;
  } = {}
): Promise<Account> {
  const provider = options.provider ?? "facebook";
  const externalId = String(++sequence);
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, connection_id, status)
    VALUES (${options.tenantId ?? TENANT_A}, ${provider},
            ${options.kind ?? KINDS[provider]!}, ${externalId}, 'Fixture',
            'oauth2', ${options.connectionId ?? null},
            ${options.status ?? "connected"})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, externalId };
}

async function seedConnection(tenantId = TENANT_A): Promise<string> {
  const { secretId } = await asApp(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "provider_access_token",
      plaintext: "fixture-access-token",
      createdBy: null
    })
  );
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id)
    VALUES (${tenantId}, 'facebook', 'oauth2', 'active', ${secretId})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const create = (
  accounts: readonly { id: string }[],
  overrides: Partial<CreateAppWebhookSubscriptionInput> = {}
) => {
  const tenantId = overrides.tenantId ?? TENANT_A;

  return asApp(tenantId, (tx) =>
    createAppWebhookSubscription(tx, store, {
      tenantId,
      actorTenantUserId: actors[tenantId]!,
      provider: "facebook",
      accountIds: accounts.map((account) => account.id),
      appSecret: SECRET,
      authorizeAccount: async () => true,
      ...overrides
    })
  );
};

async function subscribe(
  accounts: readonly { id: string }[],
  overrides: Partial<CreateAppWebhookSubscriptionInput> = {}
) {
  const result = await create(accounts, overrides);

  if (result.outcome !== "created") throw new Error(JSON.stringify(result));

  return result;
}

const named = (token: string) => {
  const parsed = parseChannelCallbackToken(token)!;

  return {
    tenantId: parsed.tenantId,
    subscriptionId: parsed.subscriptionId,
    token
  };
};

const encode = (body: unknown) =>
  new TextEncoder().encode(
    typeof body === "string" ? body : JSON.stringify(body)
  );
const metaSignature = (raw: Uint8Array, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const tiktokSignature = (
  raw: Uint8Array,
  at: number | string = NOW_SECONDS,
  secret = SECRET
) =>
  `t=${at},s=${createHmac("sha256", secret).update(`${at}.`).update(raw).digest("hex")}`;

type Deliver = {
  provider?: Provider;
  body: unknown;
  signature?: string | null;
  env?: NodeJS.ProcessEnv;
};

function deliver(token: string, options: Deliver) {
  const provider = options.provider ?? "facebook";
  const rawBody =
    options.body instanceof Uint8Array ? options.body : encode(options.body);
  const signatureHeader =
    options.signature === undefined
      ? provider === "tiktok"
        ? tiktokSignature(rawBody)
        : metaSignature(rawBody)
      : options.signature;
  const target = named(token);

  return asApp(target.tenantId, (tx) =>
    createChannelAppWebhookAdapter({
      store: webhookStore,
      env: options.env ?? ENV
    }).verifyAppWebhook(tx, {
      ...target,
      provider,
      rawBody,
      signatureHeader,
      now: NOW
    })
  );
}

const page = (...ids: string[]) => ({
  object: "page",
  entry: ids.map((id) => ({ id, time: 1, messaging: [] }))
});

async function snapshot(): Promise<string> {
  const admin = getAdminSql();

  return JSON.stringify([
    await admin`SELECT * FROM awcms_channel_webhook_subscriptions ORDER BY id`,
    await admin`SELECT * FROM awcms_channel_webhook_subscription_accounts ORDER BY account_id`,
    await admin`SELECT id, purpose, updated_at FROM awcms_channel_secrets ORDER BY id`
  ]);
}

async function subscriptionState(id: string) {
  const admin = getAdminSql();
  const row = (
    (await admin`
      SELECT status, signing_secret_id FROM awcms_channel_webhook_subscriptions
      WHERE id = ${id}
    `) as { status: string; signing_secret_id: string | null }[]
  )[0]!;
  const covered = (await admin`
    SELECT account_id FROM awcms_channel_webhook_subscription_accounts
    WHERE subscription_id = ${id}
  `) as { account_id: string }[];

  return {
    status: row.status,
    hasSecret: row.signing_secret_id !== null,
    covered: covered.map((entry) => entry.account_id).sort()
  };
}

const signingSecrets = async (): Promise<number> =>
  (
    (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_channel_secrets
      WHERE purpose = 'webhook_signing_secret'
    `) as { n: number }[]
  )[0]!.n;

const ENDED = { status: "revoked", hasSecret: false, covered: [] };

const suite = integrationEnabled ? describe : describe.skip;

suite("#2332: app-level webhooks against PostgreSQL", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    const admin = getAdminSql();

    for (const [id, code] of [
      [TENANT_A, "it2332a"],
      [TENANT_B, "it2332b"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }

    actors = {
      [TENANT_A]: await seedActor(TENANT_A),
      [TENANT_B]: await seedActor(TENANT_B)
    };
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  describe("a genuine delivery", () => {
    test("gives each listed account its own items, and drops and counts the rest", async () => {
      const [one, two, unlisted] = [
        await seedAccount(),
        await seedAccount(),
        await seedAccount()
      ];
      const foreign = await seedAccount({ tenantId: TENANT_B });
      // Listed too, but by ANOTHER subscription of this tenant.
      const elsewhere = await seedAccount();
      const { callbackToken, subscriptionId } = await subscribe([one, two]);

      await subscribe([elsewhere], { appSecret: OTHER_SECRET });

      const body = page(
        one.externalId,
        two.externalId,
        unlisted.externalId,
        foreign.externalId,
        elsewhere.externalId,
        one.externalId
      );
      const raw = encode(body);

      expect(await deliver(callbackToken, { body: raw })).toEqual({
        ok: true,
        subscriptionId,
        bodySha256: createHash("sha256").update(raw).digest("hex"),
        malformed: false,
        items: [body.entry[0]!, body.entry[1]!, body.entry[5]!].map(
          (payload) => ({
            accountId: payload.id === one.externalId ? one.id : two.id,
            externalId: payload.id,
            payload
          })
        ),
        droppedItems: 3
      });
    });

    test("Instagram and TikTok name their account in their own way", async () => {
      const instagram = await seedAccount({ provider: "instagram" });
      const tiktok = await seedAccount({ provider: "tiktok" });
      const ig = await subscribe([instagram], { provider: "instagram" });
      const tt = await subscribe([tiktok], { provider: "tiktok" });
      const event = {
        client_key: "fixture",
        event: "comment.update",
        create_time: NOW_SECONDS,
        user_openid: tiktok.externalId,
        content: '{"text":"hello"}'
      };

      expect(
        await deliver(ig.callbackToken, {
          provider: "instagram",
          body: { object: "instagram", entry: [{ id: instagram.externalId }] }
        })
      ).toMatchObject({ ok: true, items: [{ accountId: instagram.id }] });
      expect(
        await deliver(tt.callbackToken, { provider: "tiktok", body: event })
      ).toMatchObject({
        ok: true,
        items: [{ accountId: tiktok.id, payload: event }],
        droppedItems: 0
      });
      expect(
        await deliver(tt.callbackToken, {
          provider: "tiktok",
          body: { ...event, user_openid: "999999" }
        })
      ).toMatchObject({ ok: true, items: [], droppedItems: 1 });
    });

    test("the exact bytes are signed: escaped text verifies, the same text re-encoded does not", async () => {
      const account = await seedAccount();
      const { callbackToken } = await subscribe([account]);
      const raw = `{"object":"page","entry":[{"id":"${account.externalId}","text":"caf\\u00e9"}]}`;
      const signature = metaSignature(encode(raw));

      expect(await deliver(callbackToken, { body: raw })).toMatchObject({
        ok: true,
        items: [{ payload: { text: "café" } }]
      });
      expect(
        await deliver(callbackToken, {
          body: JSON.stringify(JSON.parse(raw)),
          signature
        })
      ).toEqual({ ok: false, reason: "SIGNATURE_INVALID" });
    });

    test("an account that was never connected or is disabled is dropped, a degraded one is served", async () => {
      const live = await seedAccount();
      const never = await seedAccount({ status: "pending" });
      const degraded = await seedAccount();
      const disabled = await seedAccount();
      const { callbackToken } = await subscribe([
        live,
        never,
        degraded,
        disabled
      ]);

      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'degraded'
        WHERE id = ${degraded.id}
      `;
      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'disabled'
        WHERE id = ${disabled.id}
      `;

      expect(
        await deliver(callbackToken, {
          body: page(
            live.externalId,
            never.externalId,
            degraded.externalId,
            disabled.externalId
          )
        })
      ).toMatchObject({
        items: [{ accountId: live.id }, { accountId: degraded.id }],
        droppedItems: 2
      });
    });

    test("a body about another object, or an entry without a text id, names nobody", async () => {
      const account = await seedAccount();
      const { callbackToken } = await subscribe([account]);

      expect(
        await deliver(callbackToken, {
          body: { object: "instagram", entry: [{ id: account.externalId }] }
        })
      ).toMatchObject({ ok: true, items: [], droppedItems: 1 });
      expect(
        await deliver(callbackToken, {
          body: {
            object: "page",
            entry: [{ id: Number(account.externalId) }, null, "x", {}]
          }
        })
      ).toMatchObject({ ok: true, items: [], droppedItems: 4 });
    });

    test("a signed body that is no envelope is acknowledged as malformed", async () => {
      const page1 = await seedAccount();
      const tiktok = await seedAccount({ provider: "tiktok" });
      const fb = await subscribe([page1]);
      const tt = await subscribe([tiktok], { provider: "tiktok" });
      const malformed = {
        ok: true,
        malformed: true,
        items: [],
        droppedItems: 0
      };

      for (const body of [
        "not json",
        "[]",
        "null",
        '{"object":"page"}',
        '{"entry":[]}',
        Uint8Array.from([
          ...encode('{"object":"page","entry":[],"x":"'),
          0xff,
          ...encode('"}')
        ])
      ]) {
        expect(await deliver(fb.callbackToken, { body })).toMatchObject(
          malformed
        );
      }

      expect(
        await deliver(tt.callbackToken, {
          provider: "tiktok",
          body: { user_openid: 7 }
        })
      ).toMatchObject(malformed);
    });

    test("notes the arrival, and never waits for a delivery that holds the row", async () => {
      const account = await seedAccount();
      const { callbackToken, subscriptionId } = await subscribe([account]);
      const admin = getAdminSql();

      await admin.begin(async (tx) => {
        await tx`
          SELECT id FROM awcms_channel_webhook_subscriptions
          WHERE id = ${subscriptionId} FOR UPDATE
        `;
        expect(
          await deliver(callbackToken, { body: page(account.externalId) })
        ).toMatchObject({ ok: true, items: [{ accountId: account.id }] });
      });

      const lastEvent = async () =>
        (
          (await admin`
            SELECT last_event_at FROM awcms_channel_webhook_subscriptions
            WHERE id = ${subscriptionId}
          `) as { last_event_at: Date | null }[]
        )[0]!.last_event_at;

      expect(await lastEvent()).toBeNull();
      await deliver(callbackToken, { body: page(account.externalId) });
      expect(await lastEvent()).not.toBeNull();
    });
  });

  describe("a refusal", () => {
    test("says why only to the server, and writes nothing", async () => {
      const account = await seedAccount();
      const tiktok = await seedAccount({ provider: "tiktok" });
      const fb = await subscribe([account]);
      const other = await subscribe([await seedAccount()], {
        appSecret: OTHER_SECRET
      });
      const tt = await subscribe([tiktok], { provider: "tiktok" });
      const good = encode(page(account.externalId));
      const event = encode({ user_openid: tiktok.externalId });
      const before = await snapshot();
      const wrongTail = fb.callbackToken.replace(/.{43}$/, "A".repeat(43));
      const unknown = fb.callbackToken.replace(
        fb.subscriptionId,
        crypto.randomUUID()
      );
      const crossed = fb.callbackToken.replace(
        fb.subscriptionId,
        other.subscriptionId
      );
      const cases: [string, Deliver, string][] = [
        [wrongTail, { body: good }, "TOKEN_INVALID"],
        [unknown, { body: good }, "TOKEN_INVALID"],
        [crossed, { body: good }, "TOKEN_INVALID"],
        [
          fb.callbackToken.replace(TENANT_A, TENANT_B),
          { body: good },
          "TOKEN_INVALID"
        ],
        [
          fb.callbackToken,
          { body: good, signature: metaSignature(good, OTHER_SECRET) },
          "SIGNATURE_INVALID"
        ],
        [other.callbackToken, { body: good }, "SIGNATURE_INVALID"],
        [
          fb.callbackToken,
          {
            body: encode(page(account.externalId, "1")),
            signature: metaSignature(good)
          },
          "SIGNATURE_INVALID"
        ],
        ...[null, "", "sha256=", metaSignature(good).slice(7)].map(
          (signature): [string, Deliver, string] => [
            fb.callbackToken,
            { body: good, signature },
            "SIGNATURE_INVALID"
          ]
        ),
        [
          fb.callbackToken,
          { provider: "instagram", body: good },
          "SUBSCRIPTION_INACTIVE"
        ],
        ...[
          null,
          metaSignature(event),
          `s=${"0".repeat(64)}`,
          `t=x,s=${"0".repeat(64)}`,
          // The time is part of what is signed.
          tiktokSignature(event).replace(/^t=\d+/, `t=${NOW_SECONDS - 1}`)
        ].map((signature): [string, Deliver, string] => [
          tt.callbackToken,
          { provider: "tiktok", body: event, signature },
          "SIGNATURE_INVALID"
        ]),
        ...[-301, 301].map((offset): [string, Deliver, string] => [
          tt.callbackToken,
          {
            provider: "tiktok",
            body: event,
            signature: tiktokSignature(event, NOW_SECONDS + offset)
          },
          "SIGNATURE_EXPIRED"
        ]),
        [
          fb.callbackToken,
          { body: good, env: {} as NodeJS.ProcessEnv },
          "DISABLED"
        ]
      ];

      for (const [token, options, reason] of cases) {
        expect(await deliver(token, options)).toEqual({
          ok: false,
          reason
        } as never);
      }

      expect(await snapshot()).toBe(before);
    });

    test("TikTok's five minutes include their edge, both ways", async () => {
      const account = await seedAccount({ provider: "tiktok" });
      const { callbackToken } = await subscribe([account], {
        provider: "tiktok"
      });
      const body = encode({ user_openid: account.externalId });

      for (const offset of [-300, 300]) {
        expect(
          await deliver(callbackToken, {
            provider: "tiktok",
            body,
            signature: tiktokSignature(body, NOW_SECONDS + offset)
          })
        ).toMatchObject({ ok: true, items: [{ accountId: account.id }] });
      }
    });

    test("a secret that cannot be read is a refusal, and the transaction stays usable", async () => {
      const account = await seedAccount();
      const { callbackToken } = await subscribe([account]);
      const raw = encode(page(account.externalId));
      const target = named(callbackToken);

      await asApp(TENANT_A, async (tx) => {
        expect(
          await createChannelAppWebhookAdapter({
            store: createWebhookSecretStore(() => ({
              ok: false,
              reason: "fixture"
            })),
            env: ENV
          }).verifyAppWebhook(tx, {
            ...target,
            provider: "facebook",
            rawBody: raw,
            signatureHeader: metaSignature(raw)
          })
        ).toEqual({ ok: false, reason: "SECRET_UNAVAILABLE" });
        expect(await tx`SELECT 1 AS one`).toHaveLength(1);
      });
    });

    test("a WhatsApp token does not open this door, nor the reverse", async () => {
      const admin = getAdminSql();
      const waba = (
        (await admin`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
          VALUES (${TENANT_A}, 'whatsapp_cloud', 'waba', '71', 'w', 'api_token', 'connected')
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;
      const number = (
        (await admin`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status, parent_account_id)
          VALUES (${TENANT_A}, 'whatsapp_cloud', 'waba_phone_number', '72', 'n', 'api_token', 'connected', ${waba})
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;
      const whatsapp = await asApp(TENANT_A, (tx) =>
        createMetaWebhookSubscription(
          tx,
          store,
          TENANT_A,
          actors[TENANT_A]!,
          number,
          SECRET
        )
      );

      if (whatsapp.outcome !== "created") throw new Error(whatsapp.outcome);

      const app = await subscribe([await seedAccount()]);
      const raw = encode(page("72"));

      expect(await deliver(whatsapp.callbackToken, { body: raw })).toEqual({
        ok: false,
        reason: "SUBSCRIPTION_INACTIVE"
      });
      expect(
        await asApp(TENANT_A, (tx) =>
          createChannelWebhookVerifierAdapter({
            store: webhookStore,
            env: ENV
          }).verifyMetaWebhook(tx, {
            ...named(app.callbackToken),
            rawBody: raw,
            signatureHeader: metaSignature(raw)
          })
        )
      ).toEqual({ ok: false, reason: "SUBSCRIPTION_INACTIVE" });
    });
  });

  test("a subscription that is not active refuses, though its secret is there", async () => {
    const account = await seedAccount();
    const { callbackToken, subscriptionId } = await subscribe([account]);

    for (const status of ["paused", "pending"]) {
      await getAdminSql()`
        UPDATE awcms_channel_webhook_subscriptions SET status = ${status}
        WHERE id = ${subscriptionId}
      `;
      expect(
        await deliver(callbackToken, { body: page(account.externalId) })
      ).toEqual({ ok: false, reason: "SUBSCRIPTION_INACTIVE" });
    }
  });

  test("the token alone can be asked about first", async () => {
    const { callbackToken } = await subscribe([await seedAccount()]);
    const ask = (token: string, provider: Provider = "facebook") =>
      asApp(TENANT_A, (tx) =>
        adapter.refuseAppWebhookToken(tx, { ...named(token), provider })
      );

    expect(await ask(callbackToken)).toBeNull();
    expect(await ask(callbackToken, "tiktok")).toBe("SUBSCRIPTION_INACTIVE");
    expect(await ask(callbackToken.replace(/.{43}$/, "B".repeat(43)))).toBe(
      "TOKEN_INVALID"
    );
  });

  test("the handshake echoes the challenge only to the right token", async () => {
    const { callbackToken } = await subscribe([await seedAccount()]);
    const tiktok = await subscribe(
      [await seedAccount({ provider: "tiktok" })],
      {
        provider: "tiktok"
      }
    );
    const answer = (
      token: string,
      query: Record<string, string>,
      provider: Provider = "facebook"
    ) =>
      asApp(TENANT_A, (tx) =>
        adapter.answerAppWebhookChallenge(tx, {
          ...named(token),
          provider,
          query: new URLSearchParams({
            "hub.mode": "subscribe",
            "hub.verify_token": token,
            "hub.challenge": "1158201444",
            ...query
          })
        })
      );

    expect(await answer(callbackToken, {})).toBe("1158201444");
    expect(await answer(callbackToken, { "hub.verify_token": "x" })).toBeNull();
    expect(await answer(callbackToken, { "hub.mode": "other" })).toBeNull();
    expect(
      await answer(callbackToken, { "hub.challenge": "<script>" })
    ).toBeNull();
    expect(await answer(callbackToken, {}, "instagram")).toBeNull();
    expect(
      await answer(callbackToken.replace(/.{43}$/, "C".repeat(43)), {})
    ).toBeNull();
    expect(await answer(tiktok.callbackToken, {}, "tiktok")).toBeNull();
  });

  describe("creating a subscription", () => {
    test("asks the caller about EVERY account, and one refusal writes nothing", async () => {
      const mine = await seedAccount();
      const theirs = await seedAccount();
      const asked: string[] = [];
      const before = await snapshot();

      expect(
        await create([mine, theirs], {
          authorizeAccount: async (id) => {
            asked.push(id);

            return id === mine.id;
          }
        })
      ).toEqual({ outcome: "not_found" });
      expect(asked).toEqual([mine.id, theirs.id]);
      expect(await snapshot()).toBe(before);
    });

    test("refuses what it cannot serve", async () => {
      const account = await seedAccount();
      const foreign = await seedAccount({ tenantId: TENANT_B });
      const before = await snapshot();
      const refused = (code: string) => ({ outcome: "refused", code });

      for (const [accounts, overrides, expected] of [
        [
          [account],
          { provider: "whatsapp_cloud" },
          refused("PROVIDER_NOT_SUPPORTED")
        ],
        [
          [account],
          { provider: "toString" },
          refused("PROVIDER_NOT_SUPPORTED")
        ],
        [[], {}, refused("ACCOUNT_LIST_INVALID")],
        [[account, account], {}, refused("ACCOUNT_LIST_INVALID")],
        [[{ id: "nope" }], {}, refused("ACCOUNT_LIST_INVALID")],
        [
          Array.from({ length: 51 }, () => ({ id: crypto.randomUUID() })),
          {},
          refused("ACCOUNT_LIST_INVALID")
        ],
        [[account], { appSecret: "short" }, refused("APP_SECRET_INVALID")],
        [
          [account],
          { appSecret: "with a space in it" },
          refused("APP_SECRET_INVALID")
        ],
        [[{ id: crypto.randomUUID() }], {}, { outcome: "not_found" }],
        [[account, foreign], {}, { outcome: "not_found" }],
        [
          [account, await seedAccount({ provider: "instagram" })],
          {},
          refused("ACCOUNT_NOT_ELIGIBLE")
        ],
        [
          [await seedAccount({ provider: "tiktok", kind: "creator_account" })],
          { provider: "tiktok" },
          refused("ACCOUNT_NOT_ELIGIBLE")
        ],
        [
          [await seedAccount({ status: "disabled" })],
          {},
          refused("ACCOUNT_NOT_ELIGIBLE")
        ],
        [
          [await seedAccount({ status: "revoked" })],
          {},
          refused("ACCOUNT_NOT_ELIGIBLE")
        ]
      ] as [
        { id: string }[],
        Partial<CreateAppWebhookSubscriptionInput>,
        object
      ][]) {
        expect(await create(accounts, overrides)).toEqual(expected as never);
      }

      expect(await snapshot()).toBe(before);
    });

    test("rotation ends the old token and erases its secret, and may add accounts", async () => {
      const one = await seedAccount();
      const two = await seedAccount();
      const first = await subscribe([one]);
      const second = await subscribe([two, one], { appSecret: OTHER_SECRET });
      const raw = encode(page(one.externalId));

      expect(second.rotated).toBe(1);
      expect(await subscriptionState(first.subscriptionId)).toEqual(ENDED);
      expect(await signingSecrets()).toBe(1);
      expect(await deliver(first.callbackToken, { body: raw })).toEqual({
        ok: false,
        reason: "SUBSCRIPTION_INACTIVE"
      });
      expect(
        await deliver(second.callbackToken, {
          body: raw,
          signature: metaSignature(raw, OTHER_SECRET)
        })
      ).toMatchObject({ ok: true, items: [{ accountId: one.id }] });
    });

    test("an account is not taken out of a subscription others still use", async () => {
      const one = await seedAccount();
      const two = await seedAccount();
      const first = await subscribe([one, two]);

      expect(await create([two])).toEqual({
        outcome: "refused",
        code: "SUBSCRIPTION_COVERS_OTHERS"
      });
      expect(await subscriptionState(first.subscriptionId)).toEqual({
        status: "active",
        hasSecret: true,
        covered: [one.id, two.id].sort()
      });
      expect((await create([one, two])).outcome).toBe("created");
    });

    test("the one-account way of issuing does not serve these providers", async () => {
      const account = await seedAccount();

      expect(
        await asApp(TENANT_A, (tx) =>
          issueWebhookSubscription(tx, TENANT_A, {
            id: crypto.randomUUID(),
            accountId: account.id,
            provider: "facebook",
            accountKind: "page",
            verificationMode: "secret_header",
            callbackTokenHash: `sha256:${"1".repeat(64)}`,
            createdBy: actors[TENANT_A]!
          })
        )
      ).toEqual({ outcome: "account_unavailable" });
    });
  });

  describe("the end of an account", () => {
    test("leaves the others served, also when the first one goes, and ends the subscription with the last", async () => {
      const one = await seedAccount();
      const two = await seedAccount();
      const { callbackToken, subscriptionId } = await subscribe([one, two]);
      const disconnect = (id: string) =>
        asApp(TENANT_A, (tx) =>
          disconnectAccount(tx, store, TENANT_A, actors[TENANT_A]!, id)
        );

      expect((await disconnect(one.id)).outcome).toBe("disconnected");
      expect(await subscriptionState(subscriptionId)).toEqual({
        status: "active",
        hasSecret: true,
        covered: [two.id]
      });
      expect(
        await deliver(callbackToken, {
          body: page(one.externalId, two.externalId)
        })
      ).toMatchObject({ items: [{ accountId: two.id }], droppedItems: 1 });

      expect((await disconnect(two.id)).outcome).toBe("disconnected");
      expect(await subscriptionState(subscriptionId)).toEqual(ENDED);
      expect(await signingSecrets()).toBe(0);
    });

    test("two accounts that end at the same time still end the subscription", async () => {
      const one = await seedAccount();
      const two = await seedAccount();
      const { subscriptionId } = await subscribe([one, two]);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let entered = () => {};
      const inside = new Promise<void>((resolve) => (entered = resolve));
      const first = asApp(TENANT_A, async (tx) => {
        await disconnectAccount(tx, store, TENANT_A, actors[TENANT_A]!, one.id);
        entered();
        await held;
      });

      await inside;

      const second = asApp(TENANT_A, (tx) =>
        disconnectAccount(tx, store, TENANT_A, actors[TENANT_A]!, two.id)
      );

      // Long enough for the second one to reach the row the first one holds.
      await Bun.sleep(300);
      release();
      await Promise.all([first, second]);

      expect(await subscriptionState(subscriptionId)).toEqual(ENDED);
    });

    test("revoking the connection, and the platform's claim release, end it too", async () => {
      const connectionId = await seedConnection();
      const one = await seedAccount({ connectionId });
      const two = await seedAccount({ connectionId });
      const outside = await seedAccount();
      const alone = await subscribe([one]);
      const shared = await subscribe([two, outside]);

      expect(
        await asApp(TENANT_A, (tx) =>
          revokeConnection(tx, store, TENANT_A, connectionId)
        )
      ).toEqual({
        outcome: "revoked",
        accountsRevoked: 2,
        webhookSubscriptionsEnded: 1
      });
      expect(await subscriptionState(alone.subscriptionId)).toEqual(ENDED);
      expect(await subscriptionState(shared.subscriptionId)).toEqual({
        status: "active",
        hasSecret: true,
        covered: [outside.id]
      });

      expect(
        (
          await asApp(TENANT_A, (tx) =>
            releaseHeldAccount(tx, store, TENANT_A, outside.id)
          )
        ).outcome
      ).toBe("released");
      expect(await subscriptionState(shared.subscriptionId)).toEqual(ENDED);
      expect(await signingSecrets()).toBe(0);
    });

    test("ending the subscription itself needs a say over EVERY account it covers now", async () => {
      const gone = await seedAccount();
      const one = await seedAccount();
      const two = await seedAccount();
      const { subscriptionId } = await subscribe([gone, one, two]);

      await asApp(TENANT_A, (tx) =>
        disconnectAccount(tx, store, TENANT_A, actors[TENANT_A]!, gone.id)
      );

      const end = (
        may: (id: string) => boolean,
        overrides: { provider?: string; id?: string; tenantId?: string } = {}
      ) => {
        const tenantId = overrides.tenantId ?? TENANT_A;

        return asApp(tenantId, (tx) =>
          revokeAppWebhookSubscription(tx, store, {
            tenantId,
            provider: overrides.provider ?? "facebook",
            id: overrides.id ?? subscriptionId,
            authorizeAccount: async (id) => may(id)
          })
        );
      };
      const before = await snapshot();
      const refused = { outcome: "not_found" as const };

      // The owner of the first account named, which has left, has no say.
      expect(await end((id) => id === gone.id)).toEqual(refused);
      expect(await end((id) => id !== two.id)).toEqual(refused);
      expect(await end(() => true, { provider: "tiktok" })).toEqual(refused);
      expect(await end(() => true, { id: "nope" })).toEqual(refused);
      expect(await end(() => true, { tenantId: TENANT_B })).toEqual(refused);
      expect(
        await asApp(TENANT_A, (tx) =>
          revokeWebhookSubscription(
            tx,
            TENANT_A,
            "facebook",
            subscriptionId,
            store
          )
        )
      ).toBeNull();
      expect(await snapshot()).toBe(before);

      expect(await end(() => true)).toEqual({
        outcome: "revoked",
        accountIds: [one.id, two.id].sort()
      });
      expect(await subscriptionState(subscriptionId)).toEqual(ENDED);
      expect(await signingSecrets()).toBe(0);
      expect(await end(() => true)).toEqual(refused);
    });

    test("the list shows what each live subscription covers", async () => {
      const one = await seedAccount();
      const two = await seedAccount();
      const { subscriptionId } = await subscribe([two, one]);
      const list = (tenantId: string, provider = "facebook") =>
        asApp(tenantId, (tx) =>
          listAppWebhookSubscriptions(tx, tenantId, provider)
        );

      expect(await list(TENANT_A)).toMatchObject([
        {
          id: subscriptionId,
          provider: "facebook",
          accountIds: [one.id, two.id].sort(),
          lastEventAt: null
        }
      ]);
      expect(await list(TENANT_B)).toEqual([]);
      expect(await list(TENANT_A, "whatsapp_cloud")).toEqual([]);
      expect(
        await asApp(TENANT_A, (tx) =>
          listWebhookSubscriptions(tx, TENANT_A, "facebook")
        )
      ).toEqual([]);
    });

    test("deleting an account takes it out as well", async () => {
      const account = await seedAccount({ status: "pending" });
      const { subscriptionId } = await subscribe([account]);

      await asApp(TENANT_A, (tx) =>
        deleteAccount(tx, store, TENANT_A, actors[TENANT_A]!, account.id)
      );

      expect(await subscriptionState(subscriptionId)).toEqual(ENDED);
      expect(await signingSecrets()).toBe(0);
    });

    test("an account does not end while a delivery for it is being applied", async () => {
      const account = await seedAccount();
      const { callbackToken, subscriptionId } = await subscribe([account]);
      const raw = encode(page(account.externalId));
      const order: string[] = [];
      let ending: Promise<unknown> = Promise.resolve();

      await asApp(TENANT_A, async (tx) => {
        await adapter.verifyAppWebhook(tx, {
          ...named(callbackToken),
          provider: "facebook",
          rawBody: raw,
          signatureHeader: metaSignature(raw)
        });
        ending = asApp(TENANT_A, (other) =>
          disconnectAccount(
            other,
            store,
            TENANT_A,
            actors[TENANT_A]!,
            account.id
          )
        ).then(() => order.push("ended"));
        await Bun.sleep(300);
        // What a connector does next: with the account locked first by the
        // disconnect, this would deadlock.
        await tx`
          SELECT id FROM awcms_channel_accounts
          WHERE tenant_id = ${TENANT_A} AND id = ${account.id}
          FOR KEY SHARE
        `;
        order.push("applied");
      });
      await ending;

      expect(order).toEqual(["applied", "ended"]);
      expect(await subscriptionState(subscriptionId)).toEqual(ENDED);
    });
  });

  describe("the list of accounts in the database", () => {
    const list = (
      tenantId: string,
      accountId: string,
      subscriptionId: string
    ) =>
      asApp(
        tenantId,
        (tx) => tx`
          INSERT INTO awcms_channel_webhook_subscription_accounts
            (tenant_id, account_id, subscription_id)
          VALUES (${tenantId}, ${accountId}, ${subscriptionId})
        `
      );

    test("accepts a live account of the same provider, and nothing else", async () => {
      const { subscriptionId } = await subscribe([await seedAccount()]);
      const ended = await subscribe([await seedAccount()]);

      await asApp(TENANT_A, (tx) =>
        revokeAppWebhookSubscription(tx, store, {
          tenantId: TENANT_A,
          provider: "facebook",
          id: ended.subscriptionId,
          authorizeAccount: async () => true
        })
      );

      const good = await seedAccount();

      for (const [what, account] of [
        ["another provider", await seedAccount({ provider: "instagram" })],
        ["a disabled account", await seedAccount({ status: "disabled" })],
        ["a revoked account", await seedAccount({ status: "revoked" })],
        ["another tenant's account", await seedAccount({ tenantId: TENANT_B })]
      ] as const) {
        await assertRejected(list(TENANT_A, account.id, subscriptionId), what);
      }

      await assertRejected(
        list(TENANT_A, good.id, ended.subscriptionId),
        "a revoked subscription"
      );
      await list(TENANT_A, good.id, subscriptionId);
      await assertRejected(
        list(TENANT_A, good.id, subscriptionId),
        "a second row for one account"
      );
    });

    test("is the tenant's alone, is never updated, and is closed to the worker", async () => {
      const account = await seedAccount();
      const { subscriptionId } = await subscribe([account]);

      expect(
        await asApp(
          TENANT_B,
          (tx) => tx`SELECT * FROM awcms_channel_webhook_subscription_accounts`
        )
      ).toHaveLength(0);
      await assertRejected(
        asApp(
          TENANT_A,
          (tx) => tx`
            UPDATE awcms_channel_webhook_subscription_accounts
            SET subscription_id = ${subscriptionId}
          `
        ),
        "an update"
      );

      const grants = (await getAdminSql()`
        SELECT grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_name = 'awcms_channel_webhook_subscription_accounts'
          AND grantee <> (
            SELECT pg_get_userbyid(relowner) FROM pg_class
            WHERE oid = 'awcms_channel_webhook_subscription_accounts'::regclass
          )
          AND grantee <> current_user
        ORDER BY 1, 2
      `) as { grantee: string; privilege_type: string }[];

      expect(
        grants.map((row) => `${row.grantee}:${row.privilege_type}`)
      ).toEqual(["awcms_app:DELETE", "awcms_app:INSERT", "awcms_app:SELECT"]);
    });
  });
});
