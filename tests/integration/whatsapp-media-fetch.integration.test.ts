/**
 * `whatsapp:media:fetch` against PostgreSQL (Issue #2359, ADR-0133 and ADR-0150
 * addenda of 27 December 2026): a file somebody sent, from the signed webhook to
 * the module that asked for it. The job runs as `awcms_worker`; Meta is a fake
 * that keeps what it received.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test
} from "bun:test";

import { createQueueHealthRecorder } from "../../src/lib/observability/queue-health";
import type {
  WhatsappMediaReceiveInput,
  WhatsappMediaResult
} from "../../src/modules/_shared/whatsapp-media-contract";
import type { WhatsappInboundMessage } from "../../src/modules/_shared/whatsapp-inbound-contract";
import {
  fetchWhatsappMedia,
  type FetchWhatsappMediaOptions
} from "../../src/modules/whatsapp-delivery/application/whatsapp-media-fetch";
import { requestInboundMedia } from "../../src/modules/whatsapp-delivery/application/whatsapp-media-requests";
import { eraseWhatsappRecipient } from "../../src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import type { WhatsappDownloadClient } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";
import { resolveWhatsappMetaApiVersion } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-sender-providers";
import {
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  ENV,
  PHONE,
  PHONE_DIGITS,
  TENANT_A,
  TENANT_B,
  countRows,
  credentials,
  deliverMetaWebhook,
  inTenant,
  requireWorkerRole,
  seedMetaWorld,
  senders,
  subscribe,
  type MetaNumber,
  type MetaWorld
} from "./whatsapp-meta-world";

const TABLE = "awcms_whatsapp_media_requests";
const MEDIA_ID = "1754951608042154";
const FILE_ADDRESS =
  "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=canary-address";
const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const PHOTO = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  ...new TextEncoder().encode("canary-content")
]);
const HASH = sha256(PHOTO);
const MEDIA_ENV = {
  ...ENV,
  WHATSAPP_MEDIA_FETCH_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;

type Answer = Awaited<ReturnType<WhatsappDownloadClient>>;

const json = (status: number, body: unknown): Answer => ({
  ok: true,
  status,
  bytes: new TextEncoder().encode(JSON.stringify(body))
});
const found = (fields: Record<string, unknown> = {}) =>
  json(200, {
    url: FILE_ADDRESS,
    mime_type: "image/jpeg",
    sha256: HASH,
    file_size: PHOTO.byteLength,
    id: MEDIA_ID,
    ...fields
  });
const metaError = (status: number, code: number) =>
  json(status, { error: { code, message: "refused" } });

const suite = integrationEnabled ? describe : describe.skip;

suite("whatsapp:media:fetch (#2359)", () => {
  let world: MetaWorld;
  /** What the module received. */
  let received: WhatsappMediaReceiveInput[];
  let calls: { url: string; token: string }[];
  let onReceive: (input: WhatsappMediaReceiveInput) => unknown;
  let lookup: () => Answer | Promise<Answer>;
  let download: () => Answer | Promise<Answer>;

  beforeAll(async () => {
    await setupIntegrationDatabase();
    await requireWorkerRole();
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    await resetDatabase();
    world = await seedMetaWorld();
    received = [];
    calls = [];
    onReceive = () => undefined;
    lookup = () => found();
    download = () => ({ ok: true, status: 200, bytes: PHOTO });
  }, 30_000);

  const receivers = [
    {
      moduleKey: "it_media",
      receiver: {
        key: "it_media.store",
        description: "Stores what a customer sent.",
        receive: async (input: WhatsappMediaReceiveInput) => {
          received.push(input);
          await onReceive(input);
        }
      }
    }
  ];

  const http: WhatsappDownloadClient = async (url, request) => {
    calls.push({
      url,
      token: request.headers.Authorization!.replace(/^Bearer /, "")
    });

    return new URL(url).hostname === "graph.facebook.com"
      ? lookup()
      : download();
  };

  const run = (options: Partial<FetchWhatsappMediaOptions> = {}) =>
    fetchWhatsappMedia(getWorkerRoleSql(), [TENANT_A, TENANT_B], {
      env: MEDIA_ENV,
      senders,
      credentials,
      receivers,
      http,
      ...options
    });

  const request = async (
    overrides: Record<string, unknown> = {},
    tenantId = TENANT_A
  ) => {
    const result = await inTenant(tenantId, (tx) =>
      requestInboundMedia(
        tx,
        {
          tenantId,
          receiver: "it_media.store",
          reference: `message-${crypto.randomUUID()}`,
          accountId: world.a1.id,
          mediaId: MEDIA_ID,
          sha256: HASH,
          sender: { kind: "phone", e164: PHONE },
          sentAt: new Date(Date.now() - 60_000),
          ...overrides
        } as Parameters<typeof requestInboundMedia>[1],
        { env: MEDIA_ENV, receivers }
      )
    );

    if (result.status !== "requested") throw new Error(JSON.stringify(result));

    return result.requestId;
  };

  const row = async (id: string) => {
    const [stored] = (await getAdminSql().unsafe(
      `SELECT *, extract(epoch FROM next_attempt_at - now())::int AS wait
       FROM ${TABLE} WHERE id = '${id}'`
    )) as Record<string, unknown>[];

    return stored!;
  };

  const set = (assignments: string, id?: string) =>
    getAdminSql().unsafe(
      `UPDATE ${TABLE} SET ${assignments} ${id ? `WHERE id = '${id}'` : ""}`
    );
  const due = (id?: string) => set("next_attempt_at = now()", id);

  const results = () => received.map(({ result }) => result);

  /** On another connection than the job's. */
  const erase = () =>
    inTenant(TENANT_A, (tx) =>
      eraseWhatsappRecipient(
        tx,
        {
          tenantId: TENANT_A,
          phone: PHONE,
          legalHoldGuard: { isDescriptorHeld: async () => false }
        } as never,
        MEDIA_ENV
      )
    );

  /** One request, one run: how it ended, and what the module was told. */
  const endsAs = async (
    status: string,
    reason: string | null,
    told: WhatsappMediaResult[]
  ) => {
    const id = await request();

    await run();
    expect(await row(id)).toMatchObject({
      status,
      reason,
      media_id: null,
      expected_sha256: null
    });
    expect(results()).toEqual(told);
  };
  const fails = (reason: string) =>
    endsAs("failed", reason, [{ kind: "failed", reason } as never]);

  describe("a file that arrives", () => {
    test("the bytes of a picture from a signed webhook reach the module, once", async () => {
      const token = await subscribe(TENANT_A, world.actorA, world.a1);
      const inbound: WhatsappInboundMessage[] = [];

      await deliverMetaWebhook(
        token,
        world.a1,
        {
          messages: [
            {
              from: PHONE_DIGITS,
              id: "wamid.in-photo",
              timestamp: String(Math.floor(Date.now() / 1000) - 60),
              type: "image",
              image: {
                id: MEDIA_ID,
                mime_type: "image/jpeg",
                sha256: Buffer.from(HASH, "hex").toString("base64"),
                url: FILE_ADDRESS
              }
            }
          ]
        },
        [
          {
            moduleKey: "it_media",
            handler: {
              key: "it_media.inbound",
              description: "Keeps what was written.",
              handle: async (_tx, input) => {
                inbound.push(...input.messages);
              }
            }
          }
        ]
      );
      // The webhook alone starts nothing.
      expect(await countRows(TABLE)).toBe(0);

      const [message] = inbound;
      const { image } = message!.raw as {
        image: { id: string; sha256: string };
      };
      const id = await request({
        reference: "photo-1",
        mediaId: image.id,
        sha256: image.sha256,
        sender: message!.sender,
        sentAt: message!.at
      });

      expect(await run()).toMatchObject({ claimed: 1, delivered: 1 });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        tenantId: TENANT_A,
        requestId: id,
        reference: "photo-1",
        result: {
          kind: "file",
          bytes: PHOTO,
          mimeType: "image/jpeg",
          sha256: HASH
        }
      });
      expect(calls).toEqual([
        {
          url: `https://graph.facebook.com/${resolveWhatsappMetaApiVersion(MEDIA_ENV)}/${MEDIA_ID}?phone_number_id=${world.a1.phoneNumberId}`,
          token: world.a1.token
        },
        { url: FILE_ADDRESS, token: world.a1.token }
      ]);
      expect(await row(id)).toMatchObject({ status: "delivered", attempts: 1 });

      expect(await run()).toMatchObject({ claimed: 0 });
      expect(received).toHaveLength(1);
    });

    test("two jobs at once hand it over once", async () => {
      await request();

      const both = await Promise.all([run(), run()]);

      expect(both.map(({ delivered }) => delivered).sort()).toEqual([0, 1]);
      expect(received).toHaveLength(1);
    });

    test("a row another job is taking is passed over, not waited for", async () => {
      const taken = await request();
      const free = await request();

      await getAdminSql().begin(async (tx) => {
        await tx.unsafe(
          `SELECT id FROM ${TABLE} WHERE id = '${taken}' FOR UPDATE`
        );
        expect(await run()).toMatchObject({ claimed: 1, delivered: 1 });
      });
      expect((await row(taken)).status).toBe("waiting");
      expect((await row(free)).status).toBe("delivered");
    }, 20_000);

    test("each file with the token of its own number and tenant", async () => {
      await request();
      await request({ accountId: world.a2.id });
      await request({ accountId: world.b1.id }, TENANT_B);
      await run();

      const used = (number: MetaNumber) =>
        calls.filter(
          ({ url, token }) =>
            url.endsWith(`phone_number_id=${number.phoneNumberId}`) &&
            token === number.token
        ).length;

      expect([world.a1, world.a2, world.b1].map(used)).toEqual([1, 1, 1]);
      expect(received.map(({ tenantId }) => tenantId).sort()).toEqual([
        TENANT_A,
        TENANT_A,
        TENANT_B
      ]);
    });

    test("the module writes its own tables as the worker, in this tenant", async () => {
      let seen: unknown;

      onReceive = async ({ runInTenant }) => {
        seen = await runInTenant(async (tx) => {
          const [who] = (await tx`
            SELECT current_user::text AS role,
                   current_setting('app.current_tenant_id') AS tenant
          `) as unknown[];

          return who;
        });
      };
      await request({ accountId: world.b1.id }, TENANT_B);
      await run();
      expect(seen).toEqual({ role: "awcms_worker", tenant: TENANT_B });
    });
  });

  describe("a file that does not", () => {
    test("too large by Meta's word: no download", async () => {
      lookup = () => found({ file_size: 16 * 1024 * 1024 + 1 });
      await fails("too_large");
      expect(calls).toHaveLength(1);
    });

    test("too large although Meta said otherwise", async () => {
      download = () => ({ ok: false, reason: "response_too_large" });
      await fails("too_large");
    });

    test("no longer at Meta", async () => {
      lookup = () => metaError(404, 100);
      await fails("expired");
      await due();
      await run();
      expect(calls).toHaveLength(1);
    });

    test("past its seven days while it waited: Meta is not asked", async () => {
      const id = await request();

      await set("expires_at = now() - interval '1 second'", id);
      await run();
      expect(await row(id)).toMatchObject({
        status: "failed",
        reason: "expired"
      });
      expect(results()).toEqual([{ kind: "failed", reason: "expired" }]);
      expect(calls).toEqual([]);
    });

    test("at another address: the token does not go there", async () => {
      lookup = () =>
        found({ url: "https://lookaside.fbsbx.com.example.test/" });
      await fails("refused");
      expect(calls.map(({ url }) => new URL(url).hostname)).toEqual([
        "graph.facebook.com"
      ]);
    });

    test("behind a redirect: it is refused, not followed and not tried again", async () => {
      download = () => ({ ok: false, reason: "too_many_redirects" });
      await fails("refused");
      expect(calls.map(({ url }) => new URL(url).hostname)).toEqual([
        "graph.facebook.com",
        "lookaside.fbsbx.com"
      ]);
      await due();
      await run();
      expect(calls).toHaveLength(2);
    });

    test("not the one the webhook announced", async () => {
      download = () => ({
        ok: true,
        status: 200,
        bytes: new Uint8Array([...PHOTO, 0])
      });
      await fails("hash_mismatch");
    });

    test("of a type that is not on the list, whatever Meta calls it", async () => {
      const archive = new TextEncoder().encode("PK\u0003\u0004");

      download = () => ({ ok: true, status: 200, bytes: archive });
      const id = await request({ sha256: sha256(archive) });

      await run();
      expect(await row(id)).toMatchObject({
        status: "failed",
        reason: "type_not_supported"
      });
      expect(results()).toEqual([
        { kind: "failed", reason: "type_not_supported" }
      ]);
    });
  });

  describe("a number that may not be used", () => {
    test("disconnected for good: the module is told, Meta is not asked", async () => {
      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'revoked'
        WHERE id = ${world.a1.id}
      `;
      await fails("account_unavailable");
      expect(calls).toEqual([]);
    });

    test("a number that is not at Meta: its key is not read, Meta is not asked", async () => {
      let keysRead = 0;

      await request();
      await run({
        senders: {
          ...senders,
          resolveWhatsappSender: async (tx, input) => {
            const verdict = await senders.resolveWhatsappSender(tx, input);

            return verdict.usable
              ? {
                  ...verdict,
                  sender: { ...verdict.sender, provider: "starsender" }
                }
              : verdict;
          }
        },
        credentials: {
          ...credentials,
          resolveWhatsappCredential: (tx, input) => {
            keysRead += 1;

            return credentials.resolveWhatsappCredential(tx, input);
          }
        }
      });
      expect(keysRead).toBe(0);
      expect(calls).toEqual([]);
    });

    test("an id that is not Meta's never gets into the address", async () => {
      let keysRead = 0;
      const id = await request();

      await run({
        senders: {
          ...senders,
          resolveWhatsappSender: async (tx, input) => {
            const verdict = await senders.resolveWhatsappSender(tx, input);

            return verdict.usable
              ? {
                  ...verdict,
                  sender: { ...verdict.sender, externalId: "12345&fields=url" }
                }
              : verdict;
          }
        },
        credentials: {
          ...credentials,
          resolveWhatsappCredential: (tx, input) => {
            keysRead += 1;

            return credentials.resolveWhatsappCredential(tx, input);
          }
        }
      });
      expect(await row(id)).toMatchObject({
        status: "failed",
        reason: "account_unavailable"
      });
      expect(results()).toEqual([
        { kind: "failed", reason: "account_unavailable" }
      ]);
      expect(keysRead).toBe(0);
      expect(calls).toEqual([]);
    });

    test("only for now: all its files wait, uncounted, and no other number's", async () => {
      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'degraded'
        WHERE id = ${world.a1.id}
      `;
      const first = await request();
      const second = await request();
      const other = await request({ accountId: world.a2.id });

      expect(await run()).toMatchObject({ held: 1, delivered: 1 });
      expect((await row(other)).status).toBe("delivered");
      for (const id of [first, second]) {
        const stored = await row(id);

        expect(stored).toMatchObject({ status: "waiting", attempts: 0 });
        expect(stored.wait).toBeGreaterThan(14 * 60);
      }

      await getAdminSql()`
        UPDATE awcms_channel_accounts SET status = 'connected'
        WHERE id = ${world.a1.id}
      `;
      await due(first);
      await run();
      expect((await row(first)).status).toBe("delivered");
    });

    test("a token Meta refuses is not used again for a quarter of an hour", async () => {
      lookup = () => metaError(401, 190);
      const id = await request();

      await request();
      expect(await run()).toMatchObject({ held: 1 });
      expect(calls).toHaveLength(1);
      expect(await row(id)).toMatchObject({ status: "waiting", attempts: 0 });
      expect(received).toEqual([]);
    });

    test("without the key ring every file waits", async () => {
      const id = await request();

      await run({
        credentials: {
          resolveWhatsappCredential: async () => {
            throw new Error("canary-ring");
          }
        }
      });
      expect(await row(id)).toMatchObject({ status: "waiting", attempts: 0 });
      expect(calls).toEqual([]);
    });
  });

  describe("trouble that may pass", () => {
    test("Meta is down: later again, five times, and then the module is told", async () => {
      lookup = () => ({ ok: false, reason: "request_failed" });
      const id = await request();
      const waits: number[] = [];

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect(await run()).toMatchObject({ claimed: 1, retried: 1 });
        const stored = await row(id);

        expect(stored).toMatchObject({ status: "waiting", attempts: attempt });
        waits.push(Math.round(Number(stored.wait) / 60));
        await due();
      }
      expect(waits).toEqual([2, 20, 180, 720, 2]);
      expect(received).toEqual([]);

      await run();
      expect(calls).toHaveLength(5);
      expect(await row(id)).toMatchObject({
        status: "failed",
        reason: "not_fetched"
      });
      expect(results()).toEqual([{ kind: "failed", reason: "not_fetched" }]);
    });

    test("it never waits past the end of its seven days", async () => {
      lookup = () => ({ ok: false, reason: "request_failed" });
      const id = await request();

      await set("attempts = 3, expires_at = now() + interval '1 hour'", id);
      await run();
      expect((await row(id)).wait as number).toBeLessThanOrEqual(3600);
    });

    test("one file fails for the network: the next ones of that number wait for the next run", async () => {
      lookup = () => ({ ok: false, reason: "request_failed" });
      await request();
      await request();
      expect(await run()).toMatchObject({ claimed: 1 });
      expect(calls).toHaveLength(1);
    });

    test("the module cannot store it now: fetched and handed over again, with the same id", async () => {
      onReceive = () => {
        throw new TypeError("canary-receiver");
      };
      const id = await request();

      expect(await run()).toMatchObject({ claimed: 1, retried: 1 });
      expect(await row(id)).toMatchObject({ status: "waiting", attempts: 1 });
      onReceive = () => undefined;
      await due();
      await run();
      expect(received.map(({ requestId }) => requestId)).toEqual([id, id]);
      expect((await row(id)).status).toBe("delivered");
    });

    test("a module that never manages to store it is told once more, and it ends", async () => {
      onReceive = () => {
        throw new Error("canary-receiver");
      };
      const id = await request();

      await set("attempts = 5", id);
      await run();
      expect(results()).toEqual([{ kind: "failed", reason: "not_fetched" }]);
      expect(await row(id)).toMatchObject({
        status: "failed",
        reason: "not_fetched"
      });
    });

    test("a module that hangs is left after its time, and told to stop", async () => {
      onReceive = () => new Promise(() => {});
      const id = await request();

      await run({ receiveTimeoutMs: 50 });
      expect((await row(id)).status).toBe("waiting");
      expect(received[0]!.signal.aborted).toBe(true);
      await expect(
        received[0]!.runInTenant(async () => "late")
      ).rejects.toThrow();
    });

    test("a job that died is taken over after its lease, not before", async () => {
      const id = await request();

      await set(
        "status = 'fetching', attempts = 1, next_attempt_at = now() + interval '1 minute'",
        id
      );
      expect(await run()).toMatchObject({ claimed: 0 });
      await due();
      expect(await run()).toMatchObject({ claimed: 1, delivered: 1 });
      expect(await row(id)).toMatchObject({ attempts: 2 });
    });
  });

  describe("who lost the right to it", () => {
    test("a module that is switched off for the tenant, or gone: nothing is fetched", async () => {
      const id = await request();

      await getAdminSql()`
        INSERT INTO awcms_modules (module_key, module_name)
        VALUES ('it_media', 'it_media')
        ON CONFLICT DO NOTHING
      `;
      await getAdminSql()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${TENANT_A}, 'it_media', false)
      `;
      expect(await run()).toMatchObject({ claimed: 1, cancelled: 1 });

      const second = await request({ accountId: world.b1.id }, TENANT_B);

      await run({ receivers: [] });
      for (const ended of [id, second]) {
        expect(await row(ended)).toMatchObject({
          status: "cancelled",
          reason: "receiver_unavailable",
          media_id: null
        });
      }
      expect(calls).toEqual([]);
      expect(received).toEqual([]);
    });

    test("WhatsApp itself is switched off for the tenant: nothing is fetched there", async () => {
      const id = await request();
      const other = await request({ accountId: world.b1.id }, TENANT_B);

      await getAdminSql()`
        INSERT INTO awcms_modules (module_key, module_name)
        VALUES ('whatsapp_delivery', 'WhatsApp')
        ON CONFLICT DO NOTHING
      `;
      await getAdminSql()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${TENANT_A}, 'whatsapp_delivery', false)
      `;
      expect(await run()).toMatchObject({ cancelled: 1, delivered: 1 });
      expect(await row(id)).toMatchObject({
        status: "cancelled",
        reason: "receiver_unavailable",
        media_id: null
      });
      expect((await row(other)).status).toBe("delivered");
      expect(received.map(({ tenantId }) => tenantId)).toEqual([TENANT_B]);
    });

    test("whether it is switched off cannot be read: the file waits, uncounted", async () => {
      const id = await request();

      await getAdminSql()`
        REVOKE SELECT (enabled) ON awcms_tenant_modules FROM awcms_worker
      `;
      try {
        expect(await run()).toMatchObject({ claimed: 1, held: 1 });
      } finally {
        await getAdminSql()`
          GRANT SELECT (enabled) ON awcms_tenant_modules TO awcms_worker
        `;
      }

      const waiting = await row(id);

      expect(waiting).toMatchObject({ status: "waiting", attempts: 0 });
      expect(waiting.wait).toBeGreaterThan(14 * 60);
      expect(calls).toEqual([]);
      await due(id);
      await run();
      expect((await row(id)).status).toBe("delivered");
    });

    test("the person was erased during the download: it is not handed over", async () => {
      const id = await request();

      download = async () => {
        await erase();

        return { ok: true, status: 200, bytes: PHOTO };
      };
      await run();
      expect(received).toEqual([]);
      expect(await row(id)).toMatchObject({
        status: "cancelled",
        reason: "sender_erased"
      });
    });

    test("erased while the module stores the bytes: it cannot record them, and is told so", async () => {
      const id = await request();
      let recorded = false;
      let told: unknown;

      onReceive = async ({ runInTenant }) => {
        // Nothing holds the erasure up here: this is where the bytes are stored.
        await erase();
        await runInTenant(async () => {
          recorded = true;
        }).catch((error: Error) => {
          told = error.name;
          throw error;
        });
      };
      expect(await run()).toMatchObject({ claimed: 1, lost: 1, retried: 0 });
      expect([recorded, told]).toEqual([false, "WhatsappMediaWithdrawnError"]);
      expect(await row(id)).toMatchObject({
        status: "cancelled",
        reason: "sender_erased"
      });
    });

    test("an erasure waits while the module records the file, and then finds the record", async () => {
      const id = await request();
      const order: string[] = [];
      let erasure: Promise<unknown> | undefined;

      onReceive = async ({ runInTenant }) => {
        await runInTenant(async (tx) => {
          const [me] = (await tx`SELECT pg_backend_pid() AS pid`) as {
            pid: number;
          }[];

          erasure = erase().then(() => order.push("erased"));
          for (let i = 0; i < 200; i += 1) {
            const [waits] = (await getAdminSql()`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE ${me!.pid} = ANY(pg_blocking_pids(pid))
            `) as { n: number }[];

            if (waits!.n > 0) break;
            await Bun.sleep(10);
          }
          order.push("recorded");
        });
        await erasure;
      };
      expect(await run()).toMatchObject({ claimed: 1, delivered: 0, lost: 1 });
      expect(order).toEqual(["recorded", "erased"]);
      expect(await row(id)).toMatchObject({
        status: "cancelled",
        reason: "sender_erased"
      });
    });

    test("another job took it over during the hand-over: it is recorded once", async () => {
      const id = await request();
      let recorded = false;

      onReceive = async ({ runInTenant }) => {
        await set("attempts = attempts + 1", id);
        await runInTenant(async () => {
          recorded = true;
        });
      };
      expect(await run()).toMatchObject({ lost: 1 });
      expect(recorded).toBe(false);
    });

    test("the module may open a transaction while another one of its own is open", async () => {
      const id = await request();

      onReceive = ({ runInTenant }) =>
        runInTenant(() => runInTenant(async () => undefined));
      expect(await run()).toMatchObject({ delivered: 1 });
      expect(await row(id)).toMatchObject({ status: "delivered" });
    });

    test("another job took it over during the download: not handed over twice", async () => {
      const id = await request();

      download = async () => {
        await set("attempts = attempts + 1", id);

        return { ok: true, status: 200, bytes: PHOTO };
      };
      await run();
      expect(received).toEqual([]);
      expect(await row(id)).toMatchObject({ status: "fetching", attempts: 2 });
    });
  });

  test("nothing happens while either switch is off", async () => {
    await request();

    for (const env of [
      ENV,
      { ...MEDIA_ENV, WHATSAPP_ENABLED: "false" } as NodeJS.ProcessEnv
    ]) {
      expect(await run({ env })).toMatchObject({ claimed: 0 });
    }
    expect(calls).toEqual([]);
  });

  test("the health of the queue: what waits, what is late, and which job died", async () => {
    await request();
    await set("next_attempt_at = now() - interval '10 minutes'");
    await set(
      "status = 'fetching', next_attempt_at = now() - interval '1 minute'",
      await request()
    );
    await set("status = 'delivered', next_attempt_at = NULL", await request());

    const health = createQueueHealthRecorder("whatsapp_media");

    await health.observeTenant(getWorkerRoleSql(), TENANT_A);
    const snapshot = health.flush()!;

    expect(snapshot).toMatchObject({ pending: 1, expiredLeases: 1 });
    expect(snapshot.oldestDueAgeSeconds).toBeGreaterThanOrEqual(600);
    expect(snapshot.oldestDueAgeSeconds).toBeLessThan(700);
  });

  test("no new file is started when the time is over", async () => {
    await request();
    expect(await run({ runBudgetMs: 0 })).toMatchObject({ claimed: 0 });
  });

  test("trouble with one tenant does not stop the others", async () => {
    await request();
    await request({ accountId: world.b1.id }, TENANT_B);

    const failed: string[] = [];

    await run({
      http: async (url, options) => {
        if (options.headers.Authorization!.includes(world.a1.token)) {
          throw new Error("canary-tenant");
        }

        return http(url, options);
      },
      onTenantError: async (tenantId) => {
        failed.push(tenantId);
      }
    });
    expect(failed).toEqual([TENANT_A]);
    expect(received.map(({ tenantId }) => tenantId)).toEqual([TENANT_B]);
  });

  test("no log line and no table keeps the token, the address, the content or the sender", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((name) =>
      spyOn(console, name).mockImplementation((...parts: unknown[]) => {
        lines.push(parts.map(String).join(" "));
      })
    );

    try {
      await request();
      await run();
      onReceive = ({ reference }) => {
        throw new Error(`canary-receiver ${reference} ${FILE_ADDRESS}`);
      };
      const again = await request();

      await run();
      await set("attempts = 5", again);
      await due(again);
      await run();
      lookup = () => found({ url: "https://canary-address.example.test/" });
      onReceive = () => undefined;
      await request();
      await run();
      lookup = () => metaError(401, 190);
      const held = await request();

      await run();
      // It still waits, so it still has the id; end it like the others.
      await set("status = 'failed', reason = 'expired'", held);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(lines.join("\n")).toContain("whatsapp.media.");

    const secrets = [
      world.a1.token,
      "canary-address",
      "canary-content",
      "canary-receiver",
      MEDIA_ID,
      PHONE_DIGITS,
      HASH
    ];

    for (const secret of secrets) {
      expect([secret, lines.join("\n").includes(secret)]).toEqual([
        secret,
        false
      ]);
    }

    const tables = (await getAdminSql()`
      SELECT quote_ident(tablename) AS name FROM pg_tables
      WHERE schemaname = 'public'
    `) as { name: string }[];

    expect(tables.length).toBeGreaterThan(100);
    for (const { name } of tables) {
      const [hit] = (await getAdminSql().unsafe(
        `SELECT t::text AS value FROM ${name} t
         WHERE ${secrets.map((_, n) => `t::text LIKE '%' || $${n + 1} || '%'`).join(" OR ")}
         LIMIT 1`,
        secrets
      )) as { value: string }[];

      expect([name, hit]).toEqual([name, undefined]);
    }
  });
});
