/**
 * Large and full deliveries of the public Meta webhook, through the REAL route
 * against a real PostgreSQL (Issue #2323).
 *
 * Meta documents webhook bodies of up to 3 MB and up to 1,000 updates in one
 * POST, repeats a refused delivery for up to 7 days, and never repeats one that
 * was answered 200. So for every delivery there are two good answers: 200 when
 * ALL of it was applied, or an error when none of it was. This file holds the
 * route to that, and to the two things a larger limit must not cost: a caller
 * who proves nothing gets no more of the body read than before, and a full
 * delivery does not make everybody else wait.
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
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { createRequestFromNodeRequest, writeResponse } from "astro/app/node";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  acquireWorkClassSlot,
  resetWorkClassGatesForTests
} from "../../src/lib/database/work-class";
import { type LogEntry, setLogSink } from "../../src/lib/logging/logger";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { defaultSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { createMetaWebhookSubscription } from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import { listModules } from "../../src/modules";
import { installExtensionPointSource } from "../../src/modules/_shared/extension-point-source";
import {
  defineModule,
  type ModuleDescriptor
} from "../../src/modules/_shared/module-contract";
import type { ModuleWhatsappInboundHandler } from "../../src/modules/_shared/whatsapp-inbound-contract";
import { parseChannelCallbackToken } from "../../src/modules/_shared/channel-webhook-token";
import {
  buildRecipientHashes,
  parseRecipientHashKeys
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import {
  GET as metaHandshake,
  POST as metaWebhook
} from "../../src/pages/api/v1/whatsapp/webhooks/meta/[token]";

const KIB = 1024;
const MIB = 1024 * KIB;
/** What a caller without a matching token may still have read. */
const FIRST_STAGE_BYTES = 128 * KIB;
/** Meta's documented 3 MB, read generously as 3 MiB. */
const LARGEST_BODY_BYTES = 3 * MIB;
/** What one address may send per minute before anything about it is verified. */
const ADDRESS_ALLOWANCE = 120;
/** Large bodies per minute and tenant that may turn out not to verify. */
const LARGE_BODY_ALLOWANCE = 30;

const keyOf = (multiplier: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * multiplier + 5) % 251)
  ).toString("base64");
const TEST_ENV: Record<string, string> = {
  CHANNEL_ACCOUNTS_ENABLED: "true",
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${keyOf(17)}`,
  WHATSAPP_ENABLED: "true",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${keyOf(13)}`
};
const savedEnv: Record<string, string | undefined> = {};

type World = {
  tenantId: string;
  numberId: string;
  wabaId: string;
  phoneNumberId: string;
  subscriptionToken: string;
  appSecret: string;
};
type Change = { field: string; value: Record<string, unknown> };

let serial = 7_000_000_000_000;
let address = 0;
let logged: LogEntry[] = [];

const admin = () => getHandlerAdminSql();
/** A fresh client address per request, so that no test spends another's allowance. */
const nextAddress = () => `198.51.100.${(address = (address % 250) + 1)}`;
const phoneDigits = (i: number) => `62812${String(3_000_000 + i)}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A tenant with one connected Meta number on its own WABA and an active signed subscription. */
async function seedWorld(code: string): Promise<World> {
  const tenantId = crypto.randomUUID();

  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${code}, ${code})
  `;

  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${code}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${code}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const actor = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  serial += 1;
  const wabaId = `9${serial}`;
  const phoneNumberId = `8${serial}`;
  const container = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, access_mode)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba', ${wabaId}, 'waba',
            'api_token', 'connected', 'tenant_wide')
    RETURNING id
  `) as { id: string }[];
  const number = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, parent_account_id, access_mode)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba_phone_number',
            ${phoneNumberId}, 'number', 'api_token', 'connected',
            ${container[0]!.id}, 'tenant_wide')
    RETURNING id
  `) as { id: string }[];
  const appSecret = randomBytes(16).toString("hex");
  const created = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenantId,
    (tx) =>
      createMetaWebhookSubscription(
        tx,
        defaultSecretStore,
        tenantId,
        actor[0]!.id,
        number[0]!.id,
        appSecret
      )
  );

  if (created.outcome !== "created") throw new Error(created.outcome);

  return {
    tenantId,
    numberId: number[0]!.id,
    wabaId,
    phoneNumberId,
    subscriptionToken: created.callbackToken,
    appSecret
  };
}

/** `count` messages this number already sent; message `i` is `wamid.<i>` to `phoneDigits(i)`. */
async function seedSentMessages(world: World, count: number): Promise<void> {
  const ring = parseRecipientHashKeys();

  if (!ring.ok) throw new Error("recipient key ring");

  const rows = Array.from({ length: count }, (_, i) => ({
    key: `large-${i}`,
    phone: `+${phoneDigits(i)}`,
    hash: buildRecipientHashes(world.tenantId, `+${phoneDigits(i)}`, ring)
      .primary,
    message: `wamid.${i}`
  }));

  await admin()`
    INSERT INTO awcms_whatsapp_messages
      (tenant_id, idempotency_key, template_key, purpose, recipient,
       recipient_hash, recipient_masked, body, status, provider_message_id,
       sender_account_id, sender_selection, sent_at)
    SELECT ${world.tenantId}, r.key, 'it2323.reminder', 'transactional',
           r.phone, r.hash, 'masked', '', 'sent', r.message,
           ${world.numberId}, 'explicit', now()
    FROM jsonb_to_recordset(${rows}::jsonb)
      AS r(key text, phone text, hash text, message text)
  `;
}

const messagesChange = (
  world: World,
  value: Record<string, unknown>
): Change => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: {
      display_phone_number: "15550000000",
      phone_number_id: world.phoneNumberId
    },
    ...value
  }
});

const inboundText = (i: number, body = "hello") => ({
  from: phoneDigits(i),
  id: `wamid.in.${i}`,
  timestamp: String(nowSeconds() - 60),
  type: "text",
  text: { body }
});

function delivery(world: World, changes: Change[]): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: world.wabaId, time: nowSeconds(), changes }]
  });
}

/** A delivery with one text message whose length makes the whole body exactly `size` bytes. */
function deliveryOfSize(world: World, size: number): string {
  const build = (padding: string) =>
    delivery(world, [
      messagesChange(world, { messages: [inboundText(1, padding)] })
    ]);
  const body = build("a".repeat(size - build("").length));

  expect(Buffer.byteLength(body)).toBe(size);

  return body;
}

const sign = (secret: string, body: string) =>
  `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

const forgedSignature = () => sign("not-the-app-secret", "a");

async function call(
  token: string,
  init: RequestInit,
  clientAddress: string
): Promise<Response> {
  return metaWebhook({
    request: new Request(
      `https://large.example/api/v1/whatsapp/webhooks/meta/${token}`,
      { method: "POST", ...init }
    ),
    params: { token },
    clientAddress
  } as never);
}

type Sending = { token?: string; secret?: string; address?: string };

const send = (world: World, body: string, over: Sending = {}) =>
  call(
    over.token ?? world.subscriptionToken,
    {
      headers: {
        "content-length": String(Buffer.byteLength(body)),
        "x-hub-signature-256": sign(over.secret ?? world.appSecret, body)
      },
      body
    },
    over.address ?? nextAddress()
  );

const post = async (world: World, body: string, over: Sending = {}) =>
  (await send(world, body, over)).status;

/** The same tenant and subscription, with a secret part that was never issued. */
const forgedToken = (world: World) =>
  `${world.subscriptionToken.slice(0, world.subscriptionToken.lastIndexOf(".") + 1)}${"C".repeat(43)}`;

const subscriptionId = (world: World) =>
  parseChannelCallbackToken(world.subscriptionToken)!.subscriptionId;

async function counted(query: Promise<unknown>): Promise<number> {
  return ((await query) as { n: number }[])[0]!.n;
}

const windows = (world: World) =>
  counted(admin()`
    SELECT count(*)::int AS n FROM awcms_whatsapp_service_windows
    WHERE tenant_id = ${world.tenantId}
      AND sender_account_id = ${world.numberId}
  `);
const receipts = (world: World) =>
  counted(admin()`
    SELECT count(*)::int AS n FROM awcms_whatsapp_webhook_receipts
    WHERE tenant_id = ${world.tenantId}
  `);
const withProviderStatus = (world: World, status: string) =>
  counted(admin()`
    SELECT count(*)::int AS n FROM awcms_whatsapp_messages
    WHERE tenant_id = ${world.tenantId} AND provider_status = ${status}
  `);

const entriesOf = (message: string) =>
  logged.filter((entry) => entry.message === message);

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("the Meta webhook takes what Meta may send (#2323)", () => {
  let world: World;

  beforeAll(async () => {
    for (const [name, value] of Object.entries(TEST_ENV)) {
      savedEnv[name] = process.env[name];
      process.env[name] = value;
    }

    handlerReady = await ensureHandlerDatabaseReady();
  }, 60_000);

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  }, 60_000);

  beforeEach(async () => {
    expect(handlerReady, "the handler database must be available").toBe(true);
    resetRateLimitForTests();
    await resetHandlerDatabase();
    world = await seedWorld("wa-large-a");
    logged = [];
    setLogSink((entry) => logged.push(entry));
  }, 60_000);

  afterEach(() => setLogSink(null));

  describe("many updates in one body", () => {
    test("1,000 updates are all applied", async () => {
      await seedSentMessages(world, 600);

      const body = delivery(world, [
        messagesChange(world, {
          statuses: Array.from({ length: 600 }, (_, i) => ({
            id: `wamid.${i}`,
            status: "delivered",
            timestamp: String(nowSeconds()),
            recipient_id: phoneDigits(i)
          }))
        }),
        messagesChange(world, {
          messages: Array.from({ length: 400 }, (_, i) => inboundText(i))
        })
      ]);

      expect(await post(world, body)).toBe(200);
      expect(await withProviderStatus(world, "delivered")).toBe(600);
      expect(await windows(world)).toBe(400);
    }, 60_000);

    test("as many updates as one request may hold are all looked at", async () => {
      const body = delivery(world, [
        messagesChange(world, {
          statuses: Array.from({ length: 5_000 }, (_, i) => ({
            id: `wamid.unknown.${i}`,
            status: "read"
          }))
        })
      ]);

      expect(await post(world, body)).toBe(200);
      expect(entriesOf("whatsapp.meta_webhook.accepted")).toMatchObject([
        { statusesUnmatched: 5_000 }
      ]);
    }, 60_000);

    test("more updates than one request may hold are refused whole, and a repeat is not taken for a duplicate", async () => {
      const body = delivery(world, [
        messagesChange(world, {
          messages: Array.from({ length: 5_001 }, (_, i) => ({
            from: phoneDigits(i),
            timestamp: String(nowSeconds())
          }))
        })
      ]);

      for (const attempt of ["first", "repeated"]) {
        expect(await post(world, body), attempt).toBe(413);
        expect(await windows(world), attempt).toBe(0);
        expect(await receipts(world), attempt).toBe(0);
      }

      // Signed by Meta and lost once Meta stops repeating it: an error to see.
      const refusals = entriesOf("whatsapp.meta_webhook.too_many_updates");

      expect(refusals.map((entry) => entry.level)).toEqual(["error", "error"]);
      expect(refusals[0]).toMatchObject({
        tenantId: world.tenantId,
        updates: 5_001
      });
    }, 30_000);
  });

  describe("a body above 128 KiB", () => {
    test.each([
      ["200 KiB", 200 * KIB],
      ["3 MiB (the most this route reads)", LARGEST_BODY_BYTES]
    ])("a signed body of %s is processed", async (_label, size) => {
      expect(await post(world, deliveryOfSize(world, size))).toBe(200);
      expect(await windows(world)).toBe(1);
      expect(await receipts(world)).toBe(1);
    });

    test("one byte more than 3 MiB is refused, and the log names the tenant", async () => {
      const body = deliveryOfSize(world, LARGEST_BODY_BYTES + 1);

      expect(await post(world, body)).toBe(413);
      expect(await windows(world)).toBe(0);
      expect(await receipts(world)).toBe(0);

      const refusals = entriesOf("whatsapp.meta_webhook.refused");

      expect(refusals.map((entry) => entry.level)).toEqual(["warning"]);
      expect(refusals[0]).toMatchObject({
        tenantId: world.tenantId,
        subscriptionId: subscriptionId(world),
        reason: "BODY_TOO_LARGE"
      });
    });

    test("a wrong signature is 401 and writes nothing", async () => {
      const body = deliveryOfSize(world, LARGEST_BODY_BYTES);

      expect(await post(world, body, { secret: "not-the-app-secret" })).toBe(
        401
      );
      expect(await windows(world)).toBe(0);
      expect(await receipts(world)).toBe(0);
    });
  });

  describe("a caller who has not proved to be Meta", () => {
    const CHUNK = 16 * KIB;

    /** A 3 MiB body that counts what was taken from it. */
    function countedBody() {
      let taken = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (taken >= LARGEST_BODY_BYTES) {
              controller.close();

              return;
            }

            taken += CHUNK;
            controller.enqueue(new Uint8Array(CHUNK).fill(0x61));
          }
        },
        { highWaterMark: 0 }
      );

      return { stream, taken: () => taken };
    }

    const sendCounted = async (
      token: string,
      headers: Record<string, string>,
      from: string
    ) => {
      const body = countedBody();
      const response = await call(
        token,
        {
          headers: { ...headers, "x-hub-signature-256": forgedSignature() },
          body: body.stream,
          duplex: "half"
        } as RequestInit,
        from
      );

      return { response, taken: body.taken() };
    };

    test.each([
      // Announced: nothing has to be read to know that it is large.
      ["announced", { "content-length": String(LARGEST_BODY_BYTES) }, CHUNK],
      // Not announced: the first stage is read, and at most one chunk more.
      ["not announced", {}, FIRST_STAGE_BYTES + CHUNK]
    ] as const)(
      "without a matching token gets 401 for a large body whose length is %s, and it is not read",
      async (_label, headers, most) => {
        const { response, taken } = await sendCounted(
          forgedToken(world),
          headers,
          nextAddress()
        );

        expect(response.status).toBe(401);
        expect(taken).toBeLessThanOrEqual(most);
        // The rest of the body is still on its way: this connection is over.
        expect(response.headers.get("connection")).toBe("close");
        expect(await receipts(world)).toBe(0);
      }
    );

    test("spends the address allowance with large bodies as with small ones", async () => {
      const shared = nextAddress();
      const body = deliveryOfSize(world, 200 * KIB);

      for (let i = 0; i < ADDRESS_ALLOWANCE; i += 1) {
        await post(world, body, { token: forgedToken(world), address: shared });
      }

      // No room is left there, not even for the genuine delivery.
      expect(await post(world, body, { address: shared })).toBe(429);
    }, 30_000);

    test("does not get a new allowance for every address of one IPv6 network", async () => {
      const body = deliveryOfSize(world, 2 * KIB);

      for (let i = 0; i < ADDRESS_ALLOWANCE; i += 1) {
        await post(world, body, {
          token: forgedToken(world),
          address: `2001:db8:0:1::${(i + 1).toString(16)}`
        });
      }

      expect(await post(world, body, { address: "2001:db8:0:1::ffff" })).toBe(
        429
      );
      expect(await post(world, body, { address: "2001:db8:0:2::1" })).toBe(200);
    }, 30_000);

    test("who knows the token gets only so many large bodies read, then none", async () => {
      const from = nextAddress();
      const body = deliveryOfSize(world, 200 * KIB);

      for (let i = 0; i < LARGE_BODY_ALLOWANCE; i += 1) {
        expect(
          await post(world, body, { secret: "not-the-secret", address: from })
        ).toBe(401);
      }

      const { response, taken } = await sendCounted(
        world.subscriptionToken,
        {},
        from
      );

      expect(response.status).toBe(429);
      expect(taken).toBeLessThanOrEqual(FIRST_STAGE_BYTES + CHUNK);
      expect(response.headers.get("connection")).toBe("close");
      // From however many addresses: the allowance is the tenant's.
      expect(await post(world, body)).toBe(429);
      // The operator can see why this tenant's large deliveries are late.
      expect(
        entriesOf("whatsapp.meta_webhook.refused").filter(
          (entry) => entry.reason === "TOO_MANY_LARGE_BODIES"
        )
      ).toMatchObject([
        {
          level: "warning",
          tenantId: world.tenantId,
          subscriptionId: subscriptionId(world)
        },
        { level: "warning", tenantId: world.tenantId }
      ]);

      // Small deliveries and other tenants go on, also from that address.
      const other = await seedWorld("wa-large-b");

      expect(
        await post(world, deliveryOfSize(world, 2 * KIB), { address: from })
      ).toBe(200);
      expect(
        await post(other, deliveryOfSize(other, 200 * KIB), { address: from })
      ).toBe(200);
    }, 30_000);

    test.each([
      ["a token that was never issued", "TOKEN_INVALID"],
      ["a revoked subscription", "SUBSCRIPTION_INACTIVE"],
      ["a revoked number", "BINDING_INVALID"],
      ["the channel accounts switched off", "DISABLED"]
    ] as const)(
      "%s is refused for the same reason whatever the size of the body",
      async (what, reason) => {
        const token =
          what === "a token that was never issued"
            ? forgedToken(world)
            : world.subscriptionToken;

        if (what === "a revoked subscription") {
          await admin()`
            UPDATE awcms_channel_webhook_subscriptions SET status = 'revoked'
            WHERE tenant_id = ${world.tenantId}
          `;
        }

        if (what === "a revoked number") {
          await admin()`
            UPDATE awcms_channel_accounts SET status = 'revoked'
            WHERE tenant_id = ${world.tenantId} AND id = ${world.numberId}
          `;
        }

        const enabled = process.env.CHANNEL_ACCOUNTS_ENABLED;

        if (what === "the channel accounts switched off") {
          process.env.CHANNEL_ACCOUNTS_ENABLED = "false";
        }

        try {
          for (const size of [2 * KIB, 200 * KIB]) {
            expect(
              await post(world, deliveryOfSize(world, size), { token }),
              `${size}`
            ).toBe(401);
          }
        } finally {
          process.env.CHANNEL_ACCOUNTS_ENABLED = enabled;
        }

        // A tenant may have several numbers, each with its own callback URL.
        // Named only once the token proved to be theirs: until then the caller
        // chose the ids.
        const named =
          reason === "TOKEN_INVALID" || reason === "DISABLED"
            ? undefined
            : subscriptionId(world);

        expect(
          entriesOf("whatsapp.meta_webhook.refused").map((entry) => [
            entry.level,
            entry.reason,
            entry.subscriptionId
          ])
        ).toEqual([
          ["warning", reason, named],
          ["warning", reason, named]
        ]);
        expect(await receipts(world)).toBe(0);
      }
    );

    test("a sender who goes away in the middle is no fault of the server", async () => {
      const response = await call(
        world.subscriptionToken,
        {
          headers: { "x-hub-signature-256": forgedSignature() },
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new Error("aborted"));
            }
          }),
          duplex: "half"
        } as RequestInit,
        nextAddress()
      );

      expect(response.status).toBe(408);
      expect(response.headers.get("connection")).toBe("close");
      expect(entriesOf("whatsapp.meta_webhook.failed")).toEqual([]);
      expect(entriesOf("whatsapp.meta_webhook.refused")).toMatchObject([
        { level: "warning", reason: "BODY_INCOMPLETE" }
      ]);
    });

    test("genuine large deliveries do not use that allowance up", async () => {
      const meta = nextAddress();

      for (let i = 0; i <= LARGE_BODY_ALLOWANCE; i += 1) {
        const body = deliveryOfSize(world, 200 * KIB + i);

        expect(await post(world, body, { address: meta }), `${i}`).toBe(200);
      }
    }, 30_000);

    // The rule of #1298 L6 for the attempts of an address, for large bodies.
    test("a repeated delivery and one that cannot be read do use it up", async () => {
      const genuine = deliveryOfSize(world, 200 * KIB);

      expect(await post(world, genuine)).toBe(200);

      for (let i = 0; i < LARGE_BODY_ALLOWANCE; i += 1) {
        const body =
          i % 2 === 0 ? genuine : `{ not JSON ${"a".repeat(200 * KIB + i)}`;

        expect(await post(world, body), `${i}`).toBe(200);
      }

      expect(await post(world, genuine)).toBe(429);
    }, 30_000);

    // Audit M1 of #1267, for large bodies: what one tenant's deliveries are
    // refused for must not use up the address Meta sends everybody's from.
    test.each([
      ["a revoked subscription", 200 * KIB, {}],
      ["a wrong app secret", 200 * KIB, { secret: "stale" }],
      ["a body above the limit", LARGEST_BODY_BYTES + 1, {}]
    ] as const)(
      "%s of one tenant leaves the address to the others",
      async (what, size, over) => {
        const other = await seedWorld("wa-large-b");
        const meta = nextAddress();
        const refused = deliveryOfSize(world, size);

        if (what === "a revoked subscription") {
          await admin()`
            UPDATE awcms_channel_webhook_subscriptions SET status = 'revoked'
            WHERE tenant_id = ${world.tenantId}
          `;
        }

        for (let i = 0; i <= ADDRESS_ALLOWANCE; i += 1) {
          expect(
            await post(world, refused, { ...over, address: meta })
          ).not.toBe(200);
        }

        expect(
          await post(other, deliveryOfSize(other, 200 * KIB), { address: meta })
        ).toBe(200);
        expect(await windows(world)).toBe(0);
      },
      60_000
    );
  });

  describe("a full delivery and everybody else", () => {
    test("a delivery does not wait for another one of the same number", async () => {
      const body = delivery(world, [
        messagesChange(world, { messages: [inboundText(1)] })
      ]);
      let answered: Promise<number> | undefined;
      // Another delivery of this number is being applied: it has noted the
      // event on the subscription and has not committed yet.
      const first = await admin().begin(async (tx) => {
        await tx`
          UPDATE awcms_channel_webhook_subscriptions SET last_event_at = now()
          WHERE tenant_id = ${world.tenantId}
        `;
        answered = post(world, body);

        return Promise.race([
          answered,
          Bun.sleep(4_000).then(() => "still waiting")
        ]);
      });

      await answered;
      expect(first).toBe(200);
      expect(await windows(world)).toBe(1);
    }, 30_000);

    test("deliveries do not take the slots that people's requests wait for", async () => {
      const taken = await Promise.all(
        Array.from({ length: 8 }, () =>
          acquireWorkClassSlot("interactive", 1_000)
        )
      );

      try {
        expect(await post(world, deliveryOfSize(world, 2 * KIB))).toBe(200);
        expect(await post(world, deliveryOfSize(world, 200 * KIB))).toBe(200);

        // Nor does Meta's handshake, which anybody can send as well.
        const url = new URL("https://large.example/");

        url.searchParams.set("hub.mode", "subscribe");
        url.searchParams.set("hub.challenge", "1158201444");
        url.searchParams.set("hub.verify_token", world.subscriptionToken);

        const handshake = await metaHandshake({
          request: new Request(url),
          params: { token: world.subscriptionToken },
          clientAddress: nextAddress(),
          url
        } as never);

        expect(handshake.status).toBe(200);
      } finally {
        taken.forEach((slot) => slot.release());
        resetWorkClassGatesForTests();
      }
    }, 30_000);

    test("with no slot left for deliveries Meta is asked to come back, and the route logs no failure", async () => {
      const taken = await Promise.all(
        Array.from({ length: 4 }, () =>
          acquireWorkClassSlot("background_sync", 1_000)
        )
      );

      try {
        for (const size of [2 * KIB, 200 * KIB]) {
          const response = await send(world, deliveryOfSize(world, size));

          expect(response.status, `${size}`).toBe(503);
          expect(response.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
        }
      } finally {
        taken.forEach((slot) => slot.release());
        resetWorkClassGatesForTests();
      }

      expect(entriesOf("whatsapp.meta_webhook.failed")).toEqual([]);
      expect(await receipts(world)).toBe(0);
    }, 30_000);

    test("two at once about the same messages and people, in opposite order, are both applied", async () => {
      const people = 300;

      await seedSentMessages(world, people);

      const about = (status: string, order: number[]) =>
        delivery(world, [
          messagesChange(world, {
            messages: order.map((i) => inboundText(i, status)),
            statuses: order.map((i) => ({
              id: `wamid.${i}`,
              status,
              timestamp: String(nowSeconds()),
              recipient_id: phoneDigits(i)
            }))
          })
        ]);
      const up = Array.from({ length: people }, (_, i) => i);

      expect(
        await Promise.all([
          post(world, about("delivered", up)),
          post(world, about("read", [...up].reverse()))
        ])
      ).toEqual([200, 200]);
      expect(await withProviderStatus(world, "read")).toBe(people);
      expect(await windows(world)).toBe(people);
    }, 30_000);
  });

  describe("over a real connection", () => {
    /**
     * Sends `head` and `body` and then, on the same connection, `GET /second`,
     * to the route behind Astro's own Node glue. Answers with every request the
     * server was given and what became of the connection.
     */
    async function thenSecond(token: string, head: string, body: Buffer) {
      const given: string[] = [];
      const server = http.createServer((req, res) => {
        given.push(`${req.method} ${req.url}`);

        const answer =
          req.method === "POST"
            ? metaWebhook({
                request: createRequestFromNodeRequest(req),
                params: { token },
                clientAddress: nextAddress()
              } as never)
            : new Response("second");

        void Promise.resolve(answer).then((response) =>
          writeResponse(response, res)
        );
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve)
      );

      let answer = "";
      const end = await new Promise<string>((resolve) => {
        const socket = net.connect(
          (server.address() as AddressInfo).port,
          "127.0.0.1"
        );
        let received = "";
        const stopWaiting = setTimeout(() => settle("left open"), 10_000);
        const settle = (how: string) => {
          clearTimeout(stopWaiting);
          resolve(how);
          socket.destroy();
        };

        socket.on("data", (data) => {
          received += data.toString("latin1");
          answer ||= /^HTTP\/1\.1 (\d{3})/.exec(received)?.[1] ?? "";

          if (received.includes("second")) settle("used again");
        });
        // A close while the rest is still being sent can look like an error.
        socket.on("error", () => {});
        socket.on("close", () => settle("closed"));
        socket.write(`POST /first HTTP/1.1\r\nHost: a\r\n${head}\r\n\r\n`);
        socket.write(body);
        socket.write("GET /second HTTP/1.1\r\nHost: a\r\n\r\n");
      });

      server.closeAllConnections();
      server.close();

      return { given, end, answer };
    }

    test("a body that was refused before its end closes it, and its rest is not taken for requests", async () => {
      const request = "GET /smuggled HTTP/1.1\r\nHost: a\r\n\r\n";
      const body = Buffer.alloc(LARGEST_BODY_BYTES, request);
      const chunked = Buffer.concat([
        Buffer.from(`${body.length.toString(16)}\r\n`),
        body,
        Buffer.from("\r\n0\r\n\r\n")
      ]);

      for (const [head, bytes] of [
        [`Content-Length: ${body.length}`, body],
        ["Transfer-Encoding: chunked", chunked]
      ] as const) {
        expect(
          await thenSecond(
            forgedToken(world),
            `${head}\r\nX-Hub-Signature-256: ${forgedSignature()}`,
            bytes
          ),
          head
        ).toEqual({ given: ["POST /first"], end: "closed", answer: "401" });
      }
    }, 30_000);

    test("a large body read to its end leaves it usable", async () => {
      const body = deliveryOfSize(world, 200 * KIB);

      expect(
        await thenSecond(
          world.subscriptionToken,
          `Content-Length: ${body.length}\r\nX-Hub-Signature-256: ${sign(world.appSecret, body)}`,
          Buffer.from(body)
        )
      ).toEqual({
        given: ["POST /first", "GET /second"],
        end: "used again",
        answer: "200"
      });
      expect(await windows(world)).toBe(1);
    }, 30_000);
  });

  describe("a sender without a phone number", () => {
    // Meta leaves `from` out for people who adopted a username.
    const USER_ID = "ID.13491208655302741918";
    const withoutPhone = (over: Record<string, unknown> = {}) => ({
      from_user_id: USER_ID,
      id: "wamid.in.user",
      timestamp: String(nowSeconds() - 60),
      type: "text",
      text: { body: "hello" },
      ...over
    });

    test("opens one window, stored under a keyed hash and not under the id itself", async () => {
      expect(
        await post(
          world,
          delivery(world, [
            messagesChange(world, { messages: [withoutPhone()] })
          ])
        )
      ).toBe(200);

      const rows = (await admin()`
        SELECT recipient_hash, last_inbound_at > now() - interval '5 minutes' AS recent
        FROM awcms_whatsapp_service_windows
        WHERE tenant_id = ${world.tenantId}
          AND sender_account_id = ${world.numberId}
      `) as { recipient_hash: string; recent: boolean }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.recent).toBe(true);
      expect(rows[0]!.recipient_hash).toMatch(/^k1:[0-9a-f]{64}$/);
      expect(rows[0]!.recipient_hash).not.toContain(USER_ID);
    });

    test("that names no usable id either opens none", async () => {
      expect(
        await post(
          world,
          delivery(world, [
            messagesChange(world, {
              messages: [
                withoutPhone({ from_user_id: undefined }),
                withoutPhone({ from_user_id: "13491208655302741918" }),
                withoutPhone({ from_user_id: `ID.${"9".repeat(129)}` }),
                withoutPhone({ from_user_id: { id: USER_ID } })
              ]
            })
          ])
        )
      ).toBe(200);
      expect(await windows(world)).toBe(0);
      // Meta gets a success and never repeats them: a new form of the id has
      // to be seen in the log.
      expect(entriesOf("whatsapp.meta_webhook.accepted")).toMatchObject([
        { level: "warning", unreadableSenders: 4 }
      ]);
    });

    test("a status that names its recipient only by user id still reaches its message", async () => {
      await seedSentMessages(world, 1);

      expect(
        await post(
          world,
          delivery(world, [
            messagesChange(world, {
              statuses: [
                {
                  id: "wamid.0",
                  status: "read",
                  timestamp: String(nowSeconds()),
                  recipient_user_id: USER_ID
                }
              ]
            })
          ])
        )
      ).toBe(200);
      expect(await withProviderStatus(world, "read")).toBe(1);
    });
  });

  describe("content for a module of the app", () => {
    const TABLE = "it2323_inbox";
    const SECRET = "my address is 12 Elm Street";
    type Handle = ModuleWhatsappInboundHandler["handle"];
    type Input = Parameters<Handle>[1];

    beforeAll(async () => {
      await admin().unsafe(`
        CREATE TABLE IF NOT EXISTS ${TABLE}
          (tenant_id uuid NOT NULL, message_id text PRIMARY KEY, body text);
        GRANT SELECT, INSERT ON ${TABLE} TO awcms_app;
      `);
    });

    afterAll(async () => {
      await admin().unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
    });

    // Awaited here: a query that is only returned from a hook never starts.
    beforeEach(async () => {
      await admin().unsafe(`TRUNCATE ${TABLE}`);
    });

    afterEach(() => installExtensionPointSource(listModules));

    const moduleWith = (key: string, handle: Handle): ModuleDescriptor =>
      defineModule({
        key,
        name: key,
        version: "0.0.1",
        status: "active",
        description: "Takes inbound WhatsApp content (test).",
        dependencies: ["whatsapp_delivery"],
        whatsappInboundHandlers: [
          { key: `${key}.inbox`, description: "Test inbox.", handle }
        ]
      });
    const install = (...modules: ModuleDescriptor[]) =>
      installExtensionPointSource(() => [...listModules(), ...modules]);

    /** What a module would do: one row per message, a message seen before is skipped. */
    const store: Handle = async (tx, input) => {
      for (const message of input.messages) {
        const raw = message.raw as { text?: { body?: string } };

        await tx`
          INSERT INTO it2323_inbox (tenant_id, message_id, body)
          VALUES (${input.tenantId}, ${message.providerMessageId},
                  ${raw.text?.body ?? null})
          ON CONFLICT DO NOTHING
        `;
      }
    };
    const stored = async () =>
      (
        (await admin()`
          SELECT tenant_id, message_id, body FROM it2323_inbox
          ORDER BY message_id
        `) as { tenant_id: string; message_id: string; body: string }[]
      ).map((row) => [row.tenant_id, row.message_id, row.body]);
    const saying = (text: string, i = 1) =>
      delivery(world, [
        messagesChange(world, { messages: [inboundText(i, text)] })
      ]);
    const nothingHappened = async () => {
      expect(await stored()).toEqual([]);
      expect(await receipts(world)).toBe(0);
      expect(await windows(world)).toBe(0);
    };

    test("it gets each new webhook once, in the same transaction, with what is known about the sender", async () => {
      const given: Input[] = [];

      install(
        moduleWith("it_inbox", async (tx, input) => {
          given.push(input);
          await store(tx, input);
        })
      );

      const contacts = [{ profile: { name: "Sari" }, wa_id: phoneDigits(1) }];
      const body = delivery(world, [
        messagesChange(world, {
          contacts,
          messages: [
            inboundText(1, SECRET),
            {
              ...inboundText(2, "hi"),
              from: undefined,
              from_user_id: "ID.13491208655302741918"
            }
          ]
        })
      ]);

      expect(await post(world, body)).toBe(200);
      // Meta sends it again: the receipt knows the body.
      expect(await post(world, body)).toBe(200);
      expect(given).toHaveLength(1);
      expect(given[0]).toMatchObject({
        tenantId: world.tenantId,
        accountId: world.numberId,
        phoneNumberId: world.phoneNumberId,
        messages: [
          {
            providerMessageId: "wamid.in.1",
            sender: { kind: "phone", e164: `+${phoneDigits(1)}` },
            type: "text",
            raw: { text: { body: SECRET } },
            contacts
          },
          { sender: { kind: "user_id", userId: "ID.13491208655302741918" } }
        ]
      });
      expect(given[0]!.messages[0]!.at).toBeInstanceOf(Date);
      expect(await stored()).toEqual([
        [world.tenantId, "wamid.in.1", SECRET],
        [world.tenantId, "wamid.in.2", "hi"]
      ]);
      expect(await windows(world)).toBe(2);
      expect(JSON.stringify(logged)).not.toContain(SECRET);
    });

    test("it is not asked about a webhook without messages, or about another number's", async () => {
      let asked = 0;

      install(
        moduleWith("it_inbox", async () => {
          asked += 1;
        })
      );
      await seedSentMessages(world, 1);

      for (const change of [
        messagesChange(world, {
          statuses: [{ id: "wamid.0", status: "read" }]
        }),
        messagesChange(world, {
          metadata: { phone_number_id: "1234567" },
          messages: [inboundText(1, SECRET)]
        })
      ]) {
        expect(await post(world, delivery(world, [change]))).toBe(200);
      }

      expect(asked).toBe(0);
    });

    test("when it fails nothing at all is kept, the log names it without the content, and Meta's repeat is taken", async () => {
      let broken = true;

      install(
        moduleWith("it_inbox", async (tx, input) => {
          await store(tx, input);
          if (broken) throw new Error(`cannot store: ${SECRET}`);
        })
      );

      const body = saying(SECRET);

      expect(await post(world, body)).toBe(503);
      await nothingHappened();
      expect(entriesOf("whatsapp.meta_webhook.handler_failed")).toMatchObject([
        {
          level: "error",
          tenantId: world.tenantId,
          subscriptionId: subscriptionId(world),
          handler: "it_inbox.inbox",
          error: "Error"
        }
      ]);
      expect(entriesOf("whatsapp.meta_webhook.failed")).toEqual([]);
      expect(JSON.stringify(logged)).not.toContain(SECRET);

      broken = false;
      expect(await post(world, body)).toBe(200);
      expect(await stored()).toHaveLength(1);
      expect(await windows(world)).toBe(1);
    });

    // PostgreSQL gives up the whole transaction on the first failed statement.
    // A module that hides that failure must not turn it into a success.
    test("a failed statement it hides is a failure all the same", async () => {
      install(
        moduleWith("it_inbox", async (tx) => {
          await tx`SELECT 1 / 0`.catch(() => {});
        })
      );

      expect(await post(world, saying(SECRET))).toBe(503);
      await nothingHappened();
      expect(entriesOf("whatsapp.meta_webhook.handler_failed")).toMatchObject([
        { handler: "it_inbox.inbox", sqlState: "25P02" }
      ]);
    });

    test("one failing module undoes the other's work too", async () => {
      let stores = 0;

      install(
        moduleWith("it_first", async (tx, input) => {
          await store(tx, input);
          stores += 1;
        }),
        moduleWith("it_second", async () => {
          throw new TypeError("no");
        })
      );

      expect(await post(world, saying(SECRET))).toBe(503);
      expect(stores).toBe(1);
      await nothingHappened();
    });

    test("one module cannot change what the next one is given", async () => {
      install(
        moduleWith("it_first", async (_tx, input) => {
          (input.messages[0]!.raw as { text: unknown }).text = null;
        }),
        moduleWith("it_second", store)
      );

      expect(await post(world, saying(SECRET))).toBe(200);
      expect((await stored()).map((row) => row[2])).toEqual([SECRET]);
    });

    test("a tenant that switched the module off gives it nothing, and the log counts that", async () => {
      install(moduleWith("it_inbox", store));
      await admin()`
        INSERT INTO awcms_modules (module_key, module_name)
        VALUES ('it_inbox', 'it_inbox')
        ON CONFLICT DO NOTHING
      `;
      await admin()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${world.tenantId}, 'it_inbox', false)
      `;

      expect(await post(world, saying(SECRET))).toBe(200);
      expect(await stored()).toEqual([]);
      expect(await windows(world)).toBe(1);
      expect(entriesOf("whatsapp.meta_webhook.accepted")).toMatchObject([
        { handlersRun: 0, handlersSkipped: 1 }
      ]);
    });

    test("too many messages are refused whole, also when none of them can be read", async () => {
      const body = delivery(world, [
        messagesChange(world, {
          messages: Array.from({ length: 5_001 }, () => 0)
        })
      ]);

      expect(await post(world, body)).toBe(413);
      expect(await receipts(world)).toBe(0);
    });

    test("a handler that takes too long is a failure, though it finished", async () => {
      install(
        moduleWith("it_inbox", async (tx, input) => {
          await store(tx, input);
          await Bun.sleep(2_100);
        })
      );

      expect(await post(world, saying(SECRET))).toBe(503);
      await nothingHappened();
      expect(entriesOf("whatsapp.meta_webhook.handler_failed")).toMatchObject([
        { handler: "it_inbox.inbox", error: "HandlerBudgetExceeded" }
      ]);
    });

    test("a slow statement is stopped by the database", async () => {
      install(
        moduleWith("it_inbox", async (tx) => {
          await tx`SELECT pg_sleep(20)`;
        })
      );

      const began = Date.now();

      expect(await post(world, saying(SECRET))).toBe(503);
      expect(Date.now() - began).toBeLessThan(10_000);
      expect(entriesOf("whatsapp.meta_webhook.handler_failed")).toMatchObject([
        { handler: "it_inbox.inbox", sqlState: "57014" }
      ]);
    });

    // All of Meta's webhooks come from a few addresses. The allowance of an
    // address is for callers nobody could verify, and these were verified.
    test("its failures do not use up what other tenants need", async () => {
      const other = await seedWorld("wa-large-b");
      const from = { address: nextAddress() };

      install(
        moduleWith("it_inbox", async (_tx, input) => {
          if (input.tenantId === world.tenantId) throw new Error("broken");
        })
      );

      const answers = new Set<number>();

      for (let i = 0; i <= ADDRESS_ALLOWANCE; i += 1) {
        answers.add(await post(world, saying(`${SECRET} ${i}`), from));
      }

      expect([...answers]).toEqual([503]);
      expect(
        await post(
          other,
          delivery(other, [
            messagesChange(other, { messages: [inboundText(1)] })
          ]),
          from
        )
      ).toBe(200);
    }, 60_000);

    test("a handler that waits for a lock is stopped, and nothing is kept", async () => {
      install(moduleWith("it_inbox", store));

      await admin().begin(async (tx) => {
        await tx.unsafe(`LOCK TABLE ${TABLE} IN ACCESS EXCLUSIVE MODE`);
        const began = Date.now();

        expect(await post(world, saying(SECRET))).toBe(503);
        expect(Date.now() - began).toBeLessThan(8_000);
      });

      await nothingHappened();
      expect(entriesOf("whatsapp.meta_webhook.handler_failed")).toMatchObject([
        { handler: "it_inbox.inbox", sqlState: "55P03" }
      ]);
    }, 30_000);
  });

  test("a notice from WhatsApp itself is not a message and opens no window", async () => {
    expect(
      await post(
        world,
        delivery(world, [
          messagesChange(world, {
            messages: [
              {
                ...inboundText(1),
                type: "system",
                text: undefined,
                system: {
                  body: "User A changed from one number to another",
                  type: "user_changed_number"
                }
              }
            ]
          })
        ])
      )
    ).toBe(200);
    expect(await windows(world)).toBe(0);
  });

  test("a signed body that cannot be read is accepted, and the log says so", async () => {
    expect(await post(world, "{ this is not JSON")).toBe(200);
    expect(await receipts(world)).toBe(1);

    const accepted = entriesOf("whatsapp.meta_webhook.accepted");

    expect(accepted.map((entry) => entry.level)).toEqual(["warning"]);
    expect(accepted[0]).toMatchObject({ malformed: true });
  });
});
