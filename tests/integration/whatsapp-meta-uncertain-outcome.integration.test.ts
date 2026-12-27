/**
 * A message Meta may already have taken is not sent again when its template
 * says so, and a status webhook settles what the dispatcher could not know
 * (Issue #2324, ADR-0133 sections 5.4 and 5.5).
 *
 * Everything is the real code (enqueue, dispatcher as `awcms_worker`, Meta
 * adapter, signed webhook) against PostgreSQL. Only the network is replaced, by
 * a fake Meta that counts the messages it received.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { purgeWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-queue-purge";
import { createHmac } from "node:crypto";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  resetDatabaseCircuitBreakerForTests,
  resetProviderCircuitBreakersForTests
} from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { parseChannelCallbackToken } from "../../src/modules/_shared/channel-webhook-token";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import {
  createKeyRingSecretStore,
  createWebhookSecretStore
} from "../../src/modules/channel-accounts/application/secret-store";
import {
  createChannelWebhookVerifierAdapter,
  createMetaWebhookSubscription
} from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import { enqueueWhatsappMessage } from "../../src/modules/whatsapp-delivery/application/whatsapp-enqueue";
import { eraseWhatsappRecipient } from "../../src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import { handleMetaWebhook } from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-webhook";
import {
  buildRecipientHashes,
  parseRecipientHashKeys
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import { registerWhatsappTemplate } from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";
import type { WhatsappHttpClient } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";
import { buildWhatsappSenderProvider } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-sender-providers";

const TENANT_A = "a2324000-0000-4000-8000-00000000000a";
const TENANT_B = "a2324000-0000-4000-8000-00000000000b";
const PHONE = "+6281234567890";
const PHONE_DIGITS = "6281234567890";
const OTHER_DIGITS = "6289876543210";
const SECRET = "appsecret2324appsecret2324appsec";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const HASH_KEY = bytes(13);
const SECRET_KEY = bytes(17);

const secretRing = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${SECRET_KEY}`
} as unknown as NodeJS.ProcessEnv);

if (!secretRing.ok) throw new Error(secretRing.reason);

const store = createKeyRingSecretStore(() => secretRing);
const webhookStore = createWebhookSecretStore(() => secretRing);
const ENV = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_PROVIDER: "log",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${HASH_KEY}`,
  WHATSAPP_RATE_PER_RECIPIENT_PER_HOUR: "1000",
  WHATSAPP_RATE_PER_TENANT_PER_HOUR: "100000"
} as unknown as NodeJS.ProcessEnv;
const CA_ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const recipientRing = parseRecipientHashKeys(ENV);

if (!recipientRing.ok) throw new Error("recipient ring");

const senders = createChannelAccountPortAdapter({ env: CA_ENV });
const credentials = createChannelSenderCredentialAdapter({
  store,
  env: CA_ENV
});
const verifier = createChannelWebhookVerifierAdapter({
  store: webhookStore,
  env: CA_ENV
});

for (const deliveryPolicy of ["at_most_once", "at_least_once"] as const) {
  registerWhatsappTemplate({
    key: `uncertain.${deliveryPolicy}`,
    version: 1,
    purpose: "transactional",
    body: "Reminder for {{name}}",
    variables: ["name"],
    providerTemplate: { name: "it2324_reminder", language: "id" },
    deliveryPolicy
  });
}
registerWhatsappTemplate({
  key: "uncertain.staff_reply",
  version: 1,
  purpose: "transactional",
  body: "{{text}}",
  variables: ["text"],
  multilineVariables: ["text"],
  deliveryPolicy: "at_most_once"
});

const runtime = () => getRuntimeSql();
const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(runtime(), tenantId, fn);

let sequence = 0;
const nextKey = () => `k2324-${(sequence += 1)}`;

type MetaNumber = {
  id: string;
  phoneNumberId: string;
  wabaAccountId: string | null;
  wabaId: string | null;
  token: string;
};

async function seedActor(tenantId: string): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'it2324') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`it2324-${crypto.randomUUID()}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

async function seedWaba(tenantId: string, wabaId: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba', ${wabaId}, 'waba',
            'api_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function approve(
  tenantId: string,
  wabaId: string,
  name = "it2324_reminder",
  category = "UTILITY"
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_whatsapp_meta_templates
      (tenant_id, waba_external_id, template_name, language, category,
       provider_status, evidence_ref, source, last_event_at)
    VALUES (${tenantId}, ${wabaId}, ${name}, 'id', ${category},
            'APPROVED', 'fixture', 'operator', now() - interval '1 hour')
  `;
}

/** A connected Meta number with its own API token; `wabaId: null` seeds it WITHOUT a WABA parent. */
async function seedNumber(
  tenantId: string,
  phoneNumberId: string,
  wabaId: string | null
): Promise<MetaNumber> {
  const admin = getAdminSql();
  const wabaAccountId = wabaId ? await seedWaba(tenantId, wabaId) : null;
  const rows = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, parent_account_id)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba_phone_number',
            ${phoneNumberId}, ${`n-${phoneNumberId}`}, 'api_token',
            'connected', ${wabaAccountId})
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  for (const capability of ["dm", "reply", "broadcast"]) {
    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind,
         evidence_ref, matrix_version, verified_at)
      VALUES (${tenantId}, ${id}, ${capability}, 'granted',
              'app_review_reference', 'evidence-1', ${PROVIDER_MATRIX_VERSION},
              now())
    `;
  }

  const token = `TOKEN-${phoneNumberId}`;
  const ref = await inTenant(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "api_token",
      plaintext: token,
      createdBy: null
    })
  );

  await admin`
    UPDATE awcms_channel_accounts SET secret_id = ${ref.secretId}
    WHERE id = ${id}
  `;

  return { id, phoneNumberId, wabaAccountId, wabaId, token };
}

function enqueue(
  tenantId: string,
  over: Partial<Parameters<typeof enqueueWhatsappMessage>[1]> = {}
) {
  return inTenant(tenantId, (tx) =>
    enqueueWhatsappMessage(
      tx,
      {
        tenantId,
        templateKey: "uncertain.at_most_once",
        variables: { name: "Sari" },
        recipient: { kind: "address", phone: PHONE },
        idempotencyKey: nextKey(),
        ...over
      },
      { env: ENV, senders }
    )
  );
}

type Call = { url: string; body: Record<string, unknown> };
type Answer = Awaited<ReturnType<WhatsappHttpClient>>;

const taken = (n: number): Answer => ({
  ok: true,
  status: 200,
  body: JSON.stringify({ messages: [{ id: `wamid.T${n}` }] })
});
/** What the shared HTTP seam answers for a time-out or a connection lost after the request left. */
const LOST: Answer = {
  ok: false,
  reason: "outbound request refused: request_failed"
};

/**
 * The real Meta adapter over a fake Meta that COUNTS what it received. Every
 * call is a message a person would see on their phone, whatever is answered.
 */
function fakeMeta(answer: (n: number) => Answer | Promise<Answer> = taken) {
  const received: Call[] = [];
  const http: WhatsappHttpClient = async (url, request) => {
    received.push({
      url,
      body: JSON.parse(request.body) as Record<string, unknown>
    });

    return answer(received.length);
  };

  return { received, http };
}

/** One pass of the dispatcher, `minutes` from now (a later pass sees leases and backoffs as over). */
function dispatch(tenantId: string, http: WhatsappHttpClient, minutes = 0) {
  return dispatchWhatsappQueue(getWorkerRoleSql(), tenantId, {
    env: ENV,
    senders,
    credentials,
    now: new Date(Date.now() + 1000 + minutes * 60_000),
    buildSenderProvider: (input) =>
      buildWhatsappSenderProvider({ ...input, http })
  });
}

async function row(id: string) {
  return (
    (await getAdminSql()`
      SELECT * FROM awcms_whatsapp_messages WHERE id = ${id}
    `) as Record<string, unknown>[]
  )[0]!;
}

const messageId = (result: { status: string }) =>
  (result as unknown as { messageId: string }).messageId;

async function subscribe(
  tenantId: string,
  actor: string,
  number: MetaNumber,
  appSecret: string
): Promise<string> {
  const created = await inTenant(tenantId, (tx) =>
    createMetaWebhookSubscription(
      tx,
      store,
      tenantId,
      actor,
      number.id,
      appSecret
    )
  );

  if (created.outcome !== "created") throw new Error(created.outcome);

  return created.callbackToken;
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

function deliver(token: string, body: string, signature: string | null) {
  const parsed = parseChannelCallbackToken(token);

  if (!parsed) throw new Error("token shape");

  return handleMetaWebhook(
    runtime(),
    parsed,
    { rawBody: body, signatureHeader: signature },
    {
      verifier,
      ring: recipientRing as Extract<typeof recipientRing, { ok: true }>
    }
  );
}

function statusPayload(
  wabaId: string,
  phoneNumberId: string,
  statuses: Record<string, unknown>[],
  time = Math.floor(Date.now() / 1000)
): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: wabaId,
        time,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15550000000",
                phone_number_id: phoneNumberId
              },
              statuses: statuses.map((s) => ({
                recipient_id: PHONE_DIGITS,
                timestamp: String(time),
                ...s
              }))
            }
          }
        ]
      }
    ]
  });
}

async function requireWorkerRole(): Promise<void> {
  await reassertRuntimeRoleLogins();

  if (!workerRoleActivated) {
    throw new Error(
      "awcms_worker is not provisioned or cannot log in: the worker-role assertions cannot run."
    );
  }
}

function workerTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    await requireWorkerRole();
    await fn();
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("whatsapp_delivery: an uncertain send through Meta (#2324)", () => {
  let actorA: string;
  let a1: MetaNumber;
  let a2: MetaNumber;
  let b1: MetaNumber;

  beforeAll(async () => {
    await setupIntegrationDatabase();
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    resetDatabaseCircuitBreakerForTests();

    for (const [id, code] of [
      [TENANT_A, "wa2324-a"],
      [TENANT_B, "wa2324-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }

    actorA = await seedActor(TENANT_A);
    a1 = await seedNumber(TENANT_A, "1110000000001", "2220000000001");
    a2 = await seedNumber(TENANT_A, "1110000000002", "2220000000002");
    b1 = await seedNumber(TENANT_B, "1110000000003", "2220000000003");

    for (const [tenant, number] of [
      [TENANT_A, a1],
      [TENANT_A, a2],
      [TENANT_B, b1]
    ] as const) {
      await approve(tenant, number.wabaId!);
    }
  }, 60_000);

  /** Queues one message through a1 and returns its row id. */
  async function queueOne(
    policy: "at_most_once" | "at_least_once",
    over: Parameters<typeof enqueue>[1] = {}
  ): Promise<string> {
    const queued = await enqueue(TENANT_A, {
      senderAccountId: a1.id,
      templateKey: `uncertain.${policy}`,
      ...over
    });

    expect(queued.status).toBe("queued");

    return messageId(queued);
  }

  async function deliverStatus(
    number: MetaNumber,
    token: string,
    status: Record<string, unknown>
  ) {
    const body = statusPayload(number.wabaId!, number.phoneNumberId, [status]);
    const outcome = await deliver(token, body, sign(SECRET, body));

    if (outcome.kind !== "accepted") throw new Error(outcome.kind);

    return outcome.result;
  }

  /** The row as a worker leaves it that died while it held the lease. */
  async function claimAndDie(id: string, sendStarted: boolean): Promise<void> {
    await getAdminSql()`
      UPDATE awcms_whatsapp_messages
      SET status = 'sending', next_attempt_at = now() - interval '1 minute',
          send_started_at = ${sendStarted ? new Date() : null}
      WHERE id = ${id}
    `;
  }

  async function eventTypes(id: string): Promise<string[]> {
    const rows = (await getAdminSql()`
      SELECT event_type FROM awcms_domain_events
      WHERE aggregate_id = ${id} ORDER BY occurred_at, id
    `) as { event_type: string }[];

    return rows.map((r) => r.event_type);
  }

  describe("at_most_once: Meta receives one message, whatever it answers", () => {
    for (const [name, answer] of [
      ["the connection is lost after Meta took it", LOST],
      ["Meta answers HTTP 500", { ok: true, status: 500, body: "{}" }]
    ] as const) {
      workerTest(name, async () => {
        const id = await queueOne("at_most_once");
        const meta = fakeMeta(() => answer);

        await dispatch(TENANT_A, meta.http);
        await dispatch(TENANT_A, meta.http, 60);
        await dispatch(TENANT_A, meta.http, 600);

        expect(meta.received).toHaveLength(1);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "outcome_unknown",
          delivery_policy: "at_most_once"
        });
      });
    }

    workerTest(
      "the worker died after the send started: not sent again",
      async () => {
        const id = await queueOne("at_most_once");

        await claimAndDie(id, true);

        const meta = fakeMeta();

        await dispatch(TENANT_A, meta.http);

        expect(meta.received).toHaveLength(0);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "outcome_unknown"
        });
      }
    );

    workerTest("the code around the call throws after it began", async () => {
      const id = await queueOne("at_most_once");
      const meta = fakeMeta(() => {
        throw new Error("lost in our own code");
      });

      await dispatch(TENANT_A, meta.http);
      await dispatch(TENANT_A, meta.http, 60);

      expect(meta.received).toHaveLength(1);
      expect(await row(id)).toMatchObject({
        status: "failed",
        failure_code: "outcome_unknown"
      });
    });

    workerTest(
      "an answer that is neither yes nor a clear no (HTTP 409) is unknown, a clear no is not",
      async () => {
        for (const [status, code] of [
          [409, "outcome_unknown"],
          [400, "rejected"]
        ] as const) {
          const id = await queueOne("at_most_once");

          await dispatch(
            TENANT_A,
            fakeMeta(() => ({ ok: true, status, body: "{}" })).http
          );
          expect((await row(id)).failure_code).toBe(code);
        }
      }
    );

    workerTest(
      "a possibly sent message is not called expired, refused or waiting",
      async () => {
        const holds: [string, (id: string) => Promise<unknown>][] = [
          [
            "expired",
            (id) => getAdminSql()`
              UPDATE awcms_whatsapp_messages
              SET expires_at = now() - interval '1 minute' WHERE id = ${id}`
          ],
          [
            "out of attempts",
            (id) => getAdminSql()`
              UPDATE awcms_whatsapp_messages SET retry_count = 99
              WHERE id = ${id}`
          ]
        ];

        for (const [name, hold] of holds) {
          const id = await queueOne("at_most_once");

          await claimAndDie(id, true);
          await hold(id);

          const meta = fakeMeta();

          await dispatch(TENANT_A, meta.http);
          expect([name, meta.received.length]).toEqual([name, 0]);
          expect(await row(id)).toMatchObject({
            status: "failed",
            failure_code: "outcome_unknown"
          });
        }
      }
    );

    workerTest("two passes that hold one row call Meta once", async () => {
      const id = await queueOne("at_most_once");
      const meta: ReturnType<typeof fakeMeta> = fakeMeta(async (n) => {
        // While the first call is open its lease runs out and a second pass
        // claims the row.
        if (n === 1) {
          await getAdminSql()`
            UPDATE awcms_whatsapp_messages
            SET next_attempt_at = now() - interval '1 minute' WHERE id = ${id}`;
          await dispatch(TENANT_A, meta.http);
        }

        return taken(n);
      });

      await dispatch(TENANT_A, meta.http);

      expect(meta.received).toHaveLength(1);
      expect((await row(id)).failure_code).toBe("outcome_unknown");
    });

    workerTest(
      "the cleanup job calls a possibly sent message unknown, not expired",
      async () => {
        const id = await queueOne("at_most_once");

        await claimAndDie(id, true);
        await getAdminSql()`
          UPDATE awcms_whatsapp_messages
          SET expires_at = now() - interval '1 minute' WHERE id = ${id}`;

        const purged = await purgeWhatsappQueue(
          getWorkerRoleSql(),
          TENANT_A,
          legalHoldGuardPortAdapter
        );

        expect(purged).toMatchObject({
          expiredMessages: 0,
          outcomeUnknownMessages: 1
        });
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "outcome_unknown"
        });
        expect(await eventTypes(id)).toContain("awcms.whatsapp.message.failed");
      }
    );

    workerTest(
      "the worker died before the send started: sent once",
      async () => {
        const id = await queueOne("at_most_once");

        await claimAndDie(id, false);

        const meta = fakeMeta();

        await dispatch(TENANT_A, meta.http);

        expect(meta.received).toHaveLength(1);
        expect((await row(id)).status).toBe("sent");
      }
    );

    workerTest(
      "a refusal that proves nothing was sent (HTTP 429) is retried",
      async () => {
        const id = await queueOne("at_most_once");
        const meta = fakeMeta((n) =>
          n === 1 ? { ok: true, status: 429, body: "{}" } : taken(n)
        );

        await dispatch(TENANT_A, meta.http);
        expect((await row(id)).status).toBe("retry_wait");

        await dispatch(TENANT_A, meta.http, 60);
        expect(meta.received).toHaveLength(2);
        expect((await row(id)).status).toBe("sent");
      }
    );

    workerTest(
      "the start of the send is on the row before Meta is called",
      async () => {
        const id = await queueOne("at_most_once");
        let started: unknown = "not read";
        const meta = fakeMeta(async (n) => {
          started = (await row(id)).send_started_at;

          return taken(n);
        });

        await dispatch(TENANT_A, meta.http);

        expect(started).toBeInstanceOf(Date);
      }
    );
  });

  describe("at_least_once: today's behavior", () => {
    workerTest("a lost connection is retried", async () => {
      const id = await queueOne("at_least_once");
      const meta = fakeMeta((n) => (n === 1 ? LOST : taken(n)));

      await dispatch(TENANT_A, meta.http);
      expect(await row(id)).toMatchObject({
        status: "retry_wait",
        failure_code: "network_error",
        send_started_at: null
      });

      await dispatch(TENANT_A, meta.http, 60);
      expect(meta.received).toHaveLength(2);
      expect((await row(id)).status).toBe("sent");
    });
  });

  describe("the status webhook settles a row by its own id", () => {
    const callbackOf = (meta: { received: Call[] }) =>
      meta.received[0]!.body.biz_opaque_callback_data as string;

    workerTest("an unknown outcome becomes sent", async () => {
      const token = await subscribe(TENANT_A, actorA, a1, SECRET);
      const id = await queueOne("at_most_once");
      const meta = fakeMeta(() => LOST);

      await dispatch(TENANT_A, meta.http);
      expect(callbackOf(meta)).toBe(id);

      const result = await deliverStatus(a1, token, {
        id: "wamid.LATE1",
        status: "delivered",
        biz_opaque_callback_data: callbackOf(meta)
      });

      expect(result.statusesApplied).toBe(1);
      expect(await row(id)).toMatchObject({
        status: "sent",
        provider_message_id: "wamid.LATE1",
        provider_name: "whatsapp_cloud",
        provider_status: "delivered",
        failure_code: null,
        last_error: null
      });
      expect((await row(id)).sent_at).toBeInstanceOf(Date);
      expect(await eventTypes(id)).toContain("awcms.whatsapp.message.sent");
    });

    workerTest(
      "a status that arrives before the dispatcher wrote `sent` is kept",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const id = await queueOne("at_most_once");
        const meta = fakeMeta(async (n) => {
          await deliverStatus(a1, token, {
            id: `wamid.T${n}`,
            status: "sent",
            biz_opaque_callback_data: id
          });

          return taken(n);
        });

        await dispatch(TENANT_A, meta.http);

        expect(await row(id)).toMatchObject({
          status: "sent",
          provider_message_id: "wamid.T1",
          provider_status: "sent"
        });
        expect(
          (await eventTypes(id)).filter((type) => type.endsWith(".sent"))
        ).toHaveLength(1);
        // The call was made, so its record is kept (Issue #2341).
        expect(
          await getAdminSql()`
            SELECT outcome FROM awcms_whatsapp_delivery_attempts
            WHERE message_id = ${id}
          `
        ).toEqual([{ outcome: "success" }]);
      }
    );

    workerTest(
      "a status for a message whose recipient was erased changes nothing (#2341)",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const id = await queueOne("at_most_once");
        const meta = fakeMeta(async (n) => {
          await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
            eraseWhatsappRecipient(
              tx,
              {
                tenantId: TENANT_A,
                phone: PHONE,
                legalHoldGuard: legalHoldGuardPortAdapter
              },
              ENV
            )
          );

          return taken(n);
        });

        await dispatch(TENANT_A, meta.http);
        const erased = await row(id);
        const events = await eventTypes(id);
        await deliverStatus(a1, token, {
          id: "wamid.LATE2",
          status: "delivered",
          biz_opaque_callback_data: id
        });

        expect(erased).toMatchObject({
          status: "failed",
          failure_code: "outcome_unknown",
          recipient: "[erased]"
        });
        expect(await row(id)).toEqual(erased);
        expect(await eventTypes(id)).toEqual(events);
      }
    );

    workerTest(
      "a status with the id the dispatcher wrote a moment before is applied",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const id = await queueOne("at_most_once");

        await dispatch(TENANT_A, fakeMeta().http);
        await deliverStatus(a1, token, {
          id: "wamid.T1",
          status: "read",
          biz_opaque_callback_data: id
        });

        expect(await row(id)).toMatchObject({
          provider_message_id: "wamid.T1",
          provider_status: "read"
        });
      }
    );

    workerTest(
      "two statuses of one unknown message in one webhook are both applied",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const id = await queueOne("at_most_once");

        await dispatch(TENANT_A, fakeMeta(() => LOST).http);

        const body = statusPayload(
          a1.wabaId!,
          a1.phoneNumberId,
          ["sent", "delivered"].map((status) => ({
            id: "wamid.PAIR",
            status,
            biz_opaque_callback_data: id
          }))
        );
        const outcome = await deliver(token, body, sign(SECRET, body));

        expect(outcome).toMatchObject({
          kind: "accepted",
          result: { statusesApplied: 2, statusesUnmatched: 0 }
        });
        expect(await row(id)).toMatchObject({
          status: "sent",
          provider_status: "delivered"
        });
      }
    );

    workerTest(
      "a claimed row whose send had not begun, and an at_least_once row, are not settled",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);

        for (const [policy, begun] of [
          ["at_most_once", false],
          ["at_least_once", true]
        ] as const) {
          const id = await queueOne(policy);

          await claimAndDie(id, begun);
          await deliverStatus(a1, token, {
            id: `wamid.${id}`,
            status: "sent",
            biz_opaque_callback_data: id
          });

          expect([policy, (await row(id)).status]).toEqual([policy, "sending"]);
        }
      }
    );

    workerTest("a failed status means that Meta had the message", async () => {
      const token = await subscribe(TENANT_A, actorA, a1, SECRET);
      const id = await queueOne("at_most_once");

      await dispatch(TENANT_A, fakeMeta(() => LOST).http);
      await deliverStatus(a1, token, {
        id: "wamid.FAILED",
        status: "failed",
        biz_opaque_callback_data: id
      });

      expect(await row(id)).toMatchObject({
        status: "sent",
        provider_status: "failed",
        failure_code: null
      });
    });

    workerTest(
      "a message sent without a provider id gets it; one that waits after a refusal is not settled",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const noId = await queueOne("at_most_once");

        await dispatch(
          TENANT_A,
          fakeMeta(() => ({ ok: true, status: 200, body: "{}" })).http
        );
        expect(await row(noId)).toMatchObject({
          status: "sent",
          provider_message_id: null
        });

        const waiting = await queueOne("at_most_once");

        await dispatch(
          TENANT_A,
          fakeMeta(() => ({ ok: true, status: 429, body: "{}" })).http
        );

        for (const [id, applied] of [
          [noId, 1],
          [waiting, 0]
        ] as const) {
          expect(
            (
              await deliverStatus(a1, token, {
                id: `wamid.${id}`,
                status: "delivered",
                biz_opaque_callback_data: id
              })
            ).statusesApplied
          ).toBe(applied);
        }

        expect((await row(noId)).provider_message_id).toBe(`wamid.${noId}`);
        expect((await row(waiting)).status).toBe("retry_wait");
        expect(
          (await eventTypes(noId)).filter((type) => type.endsWith(".sent"))
        ).toHaveLength(1);
      }
    );

    workerTest(
      "an at_least_once message carries no callback value and is not settled by one",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const id = await queueOne("at_least_once");
        const meta = fakeMeta(() => LOST);

        await dispatch(TENANT_A, meta.http);
        expect(callbackOf(meta)).toBeUndefined();

        expect(
          (
            await deliverStatus(a1, token, {
              id: "wamid.LATE2",
              status: "sent",
              biz_opaque_callback_data: id
            })
          ).statusesUnmatched
        ).toBe(1);
        expect((await row(id)).status).toBe("retry_wait");
      }
    );

    workerTest(
      "a refused message, and a status that names no recipient, are not settled",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const refused = await queueOne("at_most_once");

        await dispatch(
          TENANT_A,
          fakeMeta(() => ({ ok: true, status: 400, body: "{}" })).http
        );
        expect((await row(refused)).status).toBe("failed");
        expect((await row(refused)).failure_code).not.toBe("outcome_unknown");

        const unknown = await queueOne("at_most_once");

        await dispatch(TENANT_A, fakeMeta(() => LOST).http);

        for (const [id, recipient] of [
          [refused, PHONE_DIGITS],
          [unknown, undefined]
        ] as const) {
          expect(
            (
              await deliverStatus(a1, token, {
                id: `wamid.${id}`,
                status: "sent",
                recipient_id: recipient,
                biz_opaque_callback_data: id
              })
            ).statusesUnmatched
          ).toBe(1);
          expect((await row(id)).status).toBe("failed");
        }
      }
    );

    workerTest(
      "the id of another number's row, another person's, or another tenant's changes nothing",
      async () => {
        const tokenA2 = await subscribe(TENANT_A, actorA, a2, SECRET);
        const tokenA1 = await subscribe(TENANT_A, actorA, a1, SECRET);
        const actorB = await seedActor(TENANT_B);
        const tokenB = await subscribe(TENANT_B, actorB, b1, SECRET);
        const id = await queueOne("at_most_once");

        await dispatch(TENANT_A, fakeMeta(() => LOST).http);

        const before = await row(id);

        for (const [number, token, recipient] of [
          [a2, tokenA2, PHONE_DIGITS],
          [a1, tokenA1, OTHER_DIGITS],
          [b1, tokenB, PHONE_DIGITS]
        ] as const) {
          const result = await deliverStatus(number, token, {
            id: "wamid.FOREIGN",
            status: "delivered",
            recipient_id: recipient,
            biz_opaque_callback_data: id
          });

          expect(result).toMatchObject({
            statusesApplied: 0,
            statusesUnmatched: 1
          });
        }

        expect(await row(id)).toEqual(before);
      }
    );

    workerTest(
      "a row nobody tried to send is not marked sent, and a second wamid does not replace the first",
      async () => {
        const token = await subscribe(TENANT_A, actorA, a1, SECRET);
        const queued = await queueOne("at_most_once");

        expect(
          (
            await deliverStatus(a1, token, {
              id: "wamid.EARLY",
              status: "sent",
              biz_opaque_callback_data: queued
            })
          ).statusesUnmatched
        ).toBe(1);
        expect((await row(queued)).status).toBe("queued");

        await dispatch(TENANT_A, fakeMeta().http);
        expect(
          (
            await deliverStatus(a1, token, {
              id: "wamid.OTHER",
              status: "read",
              biz_opaque_callback_data: queued
            })
          ).statusesUnmatched
        ).toBe(1);
        expect(await row(queued)).toMatchObject({
          provider_message_id: "wamid.T1",
          provider_status: null
        });
      }
    );

    workerTest("a callback value that is no row id is ignored", async () => {
      const token = await subscribe(TENANT_A, actorA, a1, SECRET);

      for (const value of ["x' OR 1=1", 7, null, {}]) {
        expect(
          (
            await deliverStatus(a1, token, {
              id: `wamid.${crypto.randomUUID()}`,
              status: "sent",
              biz_opaque_callback_data: value
            })
          ).statusesUnmatched
        ).toBe(1);
      }
    });
  });

  describe("the text of a reply arrives whole, or is refused", () => {
    async function openWindow(): Promise<void> {
      await getAdminSql()`
        INSERT INTO awcms_whatsapp_service_windows
          (tenant_id, sender_account_id, recipient_hash, last_inbound_at)
        VALUES (${TENANT_A}, ${a1.id},
                ${buildRecipientHashes(TENANT_A, PHONE, recipientRing as Extract<typeof recipientRing, { ok: true }>).primary},
                now() - interval '1 minute')
      `;
    }

    workerTest(
      "1,500 characters on three lines reach Meta as they were written",
      async () => {
        await openWindow();

        const text = [1, 2, 3].map((n) => String(n).repeat(499)).join("\n");
        const queued = await enqueue(TENANT_A, {
          senderAccountId: a1.id,
          templateKey: "uncertain.staff_reply",
          variables: { text }
        });

        expect(queued.status).toBe("queued");

        const meta = fakeMeta();

        await dispatch(TENANT_A, meta.http);

        expect(meta.received[0]!.body.text).toEqual({
          preview_url: false,
          body: text
        });
      }
    );

    test("a text that is too long is refused and nothing is queued", async () => {
      await openWindow();

      expect(
        await enqueue(TENANT_A, {
          senderAccountId: a1.id,
          templateKey: "uncertain.staff_reply",
          variables: { text: "x".repeat(4097) }
        })
      ).toEqual({ status: "refused", reason: "TEXT_TOO_LONG" });
      expect(
        await enqueue(TENANT_A, {
          senderAccountId: a1.id,
          variables: { name: "x".repeat(1001) }
        })
      ).toEqual({ status: "refused", reason: "TEXT_TOO_LONG" });
      expect(
        await getAdminSql()`SELECT id FROM awcms_whatsapp_messages`
      ).toHaveLength(0);
    });
  });

  describe("the database holds the rule for the dispatcher's role", () => {
    async function asWorker(statement: (tx: Bun.TransactionSQL) => unknown) {
      return withTenantOrThrow(getWorkerRoleSql(), TENANT_A, async (tx) => {
        await statement(tx);
      });
    }

    /** Refused by the guard (23514) or the missing column grant (42501), not by a typo. */
    async function refused(
      code: "23514" | "42501",
      write: Promise<unknown>
    ): Promise<void> {
      const error = await assertRejected(write, "the dispatcher's write");

      expect((error as unknown as { errno: string }).errno).toBe(code);
    }

    workerTest(
      "the start mark cannot be removed from a row that is being sent, nor set on one that waits",
      async () => {
        const id = await queueOne("at_most_once");

        await refused(
          "23514",
          asWorker(
            (tx) => tx`
              UPDATE awcms_whatsapp_messages SET send_started_at = now()
              WHERE id = ${id}`
          )
        );
        await claimAndDie(id, true);
        await refused(
          "23514",
          asWorker(
            (tx) => tx`
              UPDATE awcms_whatsapp_messages SET send_started_at = NULL
              WHERE id = ${id}`
          )
        );
        await refused(
          "42501",
          asWorker(
            (tx) => tx`
              UPDATE awcms_whatsapp_messages SET delivery_policy = 'at_least_once'
              WHERE id = ${id}`
          )
        );
      }
    );
  });
});
