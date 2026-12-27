/**
 * A module asks for a file somebody sent over WhatsApp (Issue #2359, ADR-0133
 * and ADR-0150 addenda of 27 December 2026). This part is the request: what is
 * stored, what is refused, and how it ends by erasure and by age. Nothing here
 * reaches the network.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import type { RequestWhatsappInboundMediaInput } from "../../src/modules/_shared/ports/whatsapp-delivery-port";
import {
  getInboundMediaStatus,
  requestInboundMedia
} from "../../src/modules/whatsapp-delivery/application/whatsapp-media-requests";
import { purgeWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-queue-purge";
import {
  eraseWhatsappRecipient,
  eraseWhatsappSubject,
  whatsappErasureBlockedBy
} from "../../src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import {
  ERASED_RECIPIENT,
  buildRecipientHashes,
  buildUserIdHashes
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  assertRejected,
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
  inTenant,
  requireWorkerRole,
  ring,
  seedMetaWorld,
  type MetaWorld
} from "./whatsapp-meta-world";

const TABLE = "awcms_whatsapp_media_requests";
const LIFECYCLE_KEY = "whatsapp_delivery.media_requests";
const USER_ID = "US.13491208655302741918";
const MEDIA_ID = "1754951608042154";
const HASH = new Bun.CryptoHasher("sha256").update("a photo").digest("hex");
const HASH_BASE64 = Buffer.from(HASH, "hex").toString("base64");
const DAY_MS = 24 * 60 * 60 * 1000;
const MEDIA_ENV = {
  ...ENV,
  WHATSAPP_MEDIA_FETCH_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const RECEIVERS = [
  {
    moduleKey: "it_media",
    receiver: {
      key: "it_media.store",
      description: "Stores what a customer sent.",
      receive: async () => {}
    }
  }
];
const heldGuard = (...keys: string[]) =>
  ({
    isDescriptorHeld: async (_tx: unknown, _tenant: string, key: string) =>
      keys.includes(key)
  }) as never;

const suite = integrationEnabled ? describe : describe.skip;

suite("a request for a file somebody sent (#2359)", () => {
  let world: MetaWorld;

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
  }, 30_000);

  const input = (
    overrides: Record<string, unknown> = {}
  ): RequestWhatsappInboundMediaInput =>
    ({
      tenantId: TENANT_A,
      receiver: "it_media.store",
      reference: "message-1:0",
      accountId: world.a1.id,
      mediaId: MEDIA_ID,
      sha256: HASH_BASE64,
      sender: { kind: "phone", e164: PHONE },
      sentAt: new Date(Date.now() - 60_000),
      ...overrides
    }) as RequestWhatsappInboundMediaInput;

  const request = (
    overrides: Record<string, unknown> = {},
    env: NodeJS.ProcessEnv = MEDIA_ENV
  ) =>
    inTenant(TENANT_A, (tx) =>
      requestInboundMedia(tx, input(overrides), { env, receivers: RECEIVERS })
    );

  const requestId = async (overrides: Record<string, unknown> = {}) => {
    const result = await request(overrides);

    if (result.status !== "requested") throw new Error(JSON.stringify(result));

    return result.requestId;
  };

  const row = async (id: string) => {
    const [found] = (await getAdminSql().unsafe(
      `SELECT * FROM ${TABLE} WHERE id = '${id}'`
    )) as Record<string, unknown>[];

    return found!;
  };

  const set = (id: string, assignments: string) =>
    getAdminSql().unsafe(
      `UPDATE ${TABLE} SET ${assignments} WHERE id = '${id}'`
    );

  const status = (id: string, tenantId = TENANT_A) =>
    inTenant(tenantId, (tx) => getInboundMediaStatus(tx, tenantId, id));

  const asWorker = <T>(fn: (tx: Bun.SQL) => Promise<T>) =>
    withTenantOrThrow(getWorkerRoleSql(), TENANT_A, fn);

  describe("what is stored", () => {
    test("the ids and the hash of the file, and of the sender only a keyed hash", async () => {
      const sentAt = new Date(Date.now() - 2 * DAY_MS);
      const id = await requestId({ sentAt });
      const stored = await row(id);

      expect(stored).toMatchObject({
        receiver_key: "it_media.store",
        reference: "message-1:0",
        account_id: world.a1.id,
        media_id: MEDIA_ID,
        expected_sha256: HASH,
        max_bytes: 16 * 1024 * 1024,
        sender_hash: buildRecipientHashes(TENANT_A, PHONE, ring).primary,
        status: "waiting",
        reason: null,
        attempts: 0
      });
      expect((stored.expires_at as Date).getTime()).toBe(
        sentAt.getTime() + 7 * DAY_MS
      );
      expect(JSON.stringify(stored)).not.toContain(PHONE_DIGITS);
      expect(await status(id)).toEqual({ status: "waiting", reason: null });
    });

    test("somebody without a number is stored under the hash of the user id", async () => {
      const id = await requestId({
        sender: { kind: "user_id", userId: USER_ID }
      });
      const stored = await row(id);

      expect(stored.sender_hash).toBe(
        buildUserIdHashes(TENANT_A, USER_ID, ring).primary
      );
      expect(JSON.stringify(stored)).not.toContain(USER_ID.slice(3));
    });

    test("the values of Meta's own webhook example: the base64 hash is stored as hexadecimal", async () => {
      // `messages[0].image`, read on 27 December 2026:
      // https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/image
      const image = {
        caption: "Taj Mahal",
        mime_type: "image/jpeg",
        sha256: "SfInY0gGKTsJlUWbwxC1k+FAD0FZHvzwfpvO0zX0GUI=",
        id: "1003383421387256"
      };

      expect(
        await row(await requestId({ mediaId: image.id, sha256: image.sha256 }))
      ).toMatchObject({
        media_id: "1003383421387256",
        expected_sha256:
          "49f227634806293b0995459bc310b593e1400f41591efcf07e9bced335f41942"
      });
    });

    test("a hash in hexadecimal is stored like one in base64", async () => {
      expect(
        (await row(await requestId({ sha256: HASH }))).expected_sha256
      ).toBe(HASH);
    });

    test("the same reference is one request, also from two clicks at once", async () => {
      const [first, second] = await Promise.all([request(), request()]);
      const id = (first as { requestId: string }).requestId;

      expect([first.status, second.status].sort()).toEqual([
        "duplicate",
        "requested"
      ]);
      expect((second as { requestId: string }).requestId).toBe(id);
      expect(await request()).toEqual({ status: "duplicate", requestId: id });
      expect(await countRows(TABLE)).toBe(1);
    });

    test("a time in the future does not make the request live longer", async () => {
      const id = await requestId({
        sentAt: new Date(Date.now() + 30 * DAY_MS)
      });

      expect(
        ((await row(id)).expires_at as Date).getTime()
      ).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS);
    });

    test("a job of the module may ask as well", async () => {
      const result = await asWorker((tx) =>
        requestInboundMedia(tx as Bun.TransactionSQL, input(), {
          env: MEDIA_ENV,
          receivers: RECEIVERS
        })
      );

      expect(result.status).toBe("requested");
    });
  });

  describe("what is refused", () => {
    const refusedWith = async (
      reason: string,
      overrides: Record<string, unknown> = {},
      env?: NodeJS.ProcessEnv
    ) => {
      expect([overrides, await request(overrides, env)]).toEqual([
        overrides,
        { status: "refused", reason }
      ]);
      expect(await countRows(TABLE)).toBe(0);
    };

    test("everything while the deployment has not switched it on", async () => {
      await refusedWith("DISABLED", {}, ENV);
      await refusedWith("DISABLED", {}, {
        ...MEDIA_ENV,
        WHATSAPP_ENABLED: undefined
      } as unknown as NodeJS.ProcessEnv);
    });

    test("a tenant that has switched WhatsApp off", async () => {
      await getAdminSql()`
        INSERT INTO awcms_modules (module_key, module_name)
        VALUES ('whatsapp_delivery', 'WhatsApp')
        ON CONFLICT DO NOTHING
      `;
      await getAdminSql()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${TENANT_A}, 'whatsapp_delivery', false)
      `;
      await refusedWith("DISABLED");
      await getAdminSql()`UPDATE awcms_tenant_modules SET enabled = true`;
      expect(await request()).toMatchObject({ status: "requested" });
    });

    test("a receiver nobody declared, and a request without the key ring", async () => {
      await refusedWith("RECEIVER_UNKNOWN", { receiver: "it_media.other" });
      await refusedWith("MISCONFIGURED", {}, {
        ...MEDIA_ENV,
        WHATSAPP_RECIPIENT_HASH_KEYS: undefined
      } as unknown as NodeJS.ProcessEnv);
    });

    test("a file older than seven days: Meta has deleted its id", async () => {
      await refusedWith("EXPIRED", {
        sentAt: new Date(Date.now() - 7 * DAY_MS)
      });
    });

    test("any value of another form, and any key that is not known", async () => {
      for (const overrides of [
        // PostgreSQL would refuse it, and end the caller's transaction with it.
        { tenantId: "not-a-uuid" },
        { receiver: 7 },
        { reference: "" },
        { reference: "a b" },
        { reference: "../etc" },
        { reference: "r".repeat(201) },
        { accountId: "not-a-uuid" },
        { mediaId: "" },
        { mediaId: "12/../34" },
        { mediaId: "1".repeat(41) },
        { mediaId: 1754951608042154 },
        { sha256: "" },
        { sha256: HASH.slice(1) },
        { sha256: HASH.toUpperCase() },
        { sha256: HASH_BASE64.slice(0, -1) },
        { sha256: Buffer.from(HASH, "hex").toString("base64url") },
        { sha256: `${HASH_BASE64}\n` },
        { sha256: Buffer.from("short").toString("base64") },
        { sender: null },
        { sender: { kind: "phone", e164: "0812" } },
        { sender: { kind: "phone", e164: PHONE, userId: USER_ID } },
        { sender: { kind: "user_id", userId: "US.ENT.1349" } },
        { sender: { kind: "other", e164: PHONE } },
        { sentAt: "2026-12-27T00:00:00Z" },
        { sentAt: new Date(Number.NaN) },
        { maxBytes: 0 },
        { maxBytes: 1.5 },
        { maxBytes: 16 * 1024 * 1024 + 1 },
        { url: "https://example.test/file" }
      ]) {
        await refusedWith("INPUT_INVALID", overrides);
      }
    });

    test("an account that is not a live Meta number of this tenant", async () => {
      await refusedWith("ACCOUNT_NOT_SUPPORTED", { accountId: world.b1.id });
      await refusedWith("ACCOUNT_NOT_SUPPORTED", {
        accountId: world.a1.wabaAccountId
      });
      await refusedWith("ACCOUNT_NOT_SUPPORTED", {
        accountId: crypto.randomUUID()
      });
      await getAdminSql()`
        UPDATE awcms_channel_accounts
        SET deleted_at = now(), deleted_by = ${world.actorA}, status = 'deleted'
        WHERE id = ${world.a1.id}
      `;
      await refusedWith("ACCOUNT_NOT_SUPPORTED");

      const [other] = (await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${TENANT_A}, 'starsender', 'device', 'device-1', 'device',
                'device_key', 'pending')
        RETURNING id
      `) as { id: string }[];

      await refusedWith("ACCOUNT_NOT_SUPPORTED", { accountId: other!.id });
    });

    test("more than a thousand waiting files of one tenant", async () => {
      const id = await requestId();

      await getAdminSql().unsafe(`
        INSERT INTO ${TABLE}
          (tenant_id, receiver_key, reference, account_id, media_id,
           expected_sha256, max_bytes, sender_hash, expires_at)
        SELECT tenant_id, receiver_key, 'fill-' || n, account_id, media_id,
               expected_sha256, max_bytes, sender_hash, expires_at
        FROM ${TABLE}, generate_series(1, 999) AS n WHERE id = '${id}'
      `);
      expect(await request({ reference: "one-more" })).toEqual({
        status: "refused",
        reason: "RATE_LIMITED"
      });
      // The answer for a file that is already asked for does not change.
      expect(await request()).toEqual({ status: "duplicate", requestId: id });

      await set(id, "status = 'delivered', next_attempt_at = NULL");
      expect(await request({ reference: "one-more" })).toMatchObject({
        status: "requested"
      });
    });
  });

  describe("the rules of the table", () => {
    test("another tenant sees nothing", async () => {
      expect(await status(await requestId(), TENANT_B)).toBeNull();

      // Also when a query forgets the tenant.
      const count = (tenantId: string) =>
        inTenant(tenantId, async (tx) => {
          const [seen] = (await tx.unsafe(
            `SELECT count(*)::int AS n FROM ${TABLE}`
          )) as { n: number }[];

          return seen!.n;
        });

      expect(await count(TENANT_A)).toBe(1);
      expect(await count(TENANT_B)).toBe(0);
    });

    test("an ended request keeps no id and no hash of the file, and stays ended", async () => {
      for (const [end, reason] of [
        ["delivered", "NULL"],
        ["failed", "'too_large'"],
        ["cancelled", "'receiver_unavailable'"]
      ] as const) {
        const id = await requestId({ reference: end });

        await set(
          id,
          `status = '${end}', reason = ${reason}, next_attempt_at = NULL`
        );
        expect(await row(id)).toMatchObject({
          status: end,
          media_id: null,
          expected_sha256: null
        });
        await assertRejected(
          set(
            id,
            `status = 'waiting', reason = NULL, next_attempt_at = now(),
             media_id = '1', expected_sha256 = '${HASH}'`
          ),
          `reopening a ${end} request`
        );
      }
    });

    test("the job may move a request on, but not change what was asked or delete it early", async () => {
      const id = await requestId();

      for (const change of [
        "receiver_key = 'it_media.other'",
        "reference = 'x'",
        "media_id = '1'",
        "expected_sha256 = NULL",
        "account_id = NULL",
        "max_bytes = 1",
        "sender_hash = 'x'",
        "expires_at = now()",
        "created_at = now() - interval '9 days'"
      ]) {
        const error = await assertRejected(
          asWorker((tx) => tx.unsafe(`UPDATE ${TABLE} SET ${change}`)),
          `the worker changing ${change}`
        );

        expect((error as { errno?: string }).errno).toBe("42501");
      }

      await asWorker((tx) =>
        tx.unsafe(`UPDATE ${TABLE} SET status = 'fetching', attempts = 1`)
      );
      await asWorker((tx) => tx.unsafe(`DELETE FROM ${TABLE}`));
      expect(await countRows(TABLE)).toBe(1);
      await set(id, "created_at = now() - interval '9 days'");
      await asWorker((tx) => tx.unsafe(`DELETE FROM ${TABLE}`));
      expect(await countRows(TABLE)).toBe(0);
    });

    test("the application may not delete one, and its age is the clock of the database", async () => {
      const id = await requestId();
      const error = await assertRejected(
        inTenant(TENANT_A, (tx) => tx.unsafe(`DELETE FROM ${TABLE}`)),
        "the application deleting a request"
      );

      expect((error as { errno?: string }).errno).toBe("42501");
      await getAdminSql().unsafe(`
        INSERT INTO ${TABLE}
          (tenant_id, receiver_key, reference, account_id, media_id,
           expected_sha256, max_bytes, sender_hash, expires_at, created_at)
        SELECT tenant_id, receiver_key, 'old', account_id, media_id,
               expected_sha256, max_bytes, sender_hash, expires_at,
               now() - interval '9 days'
        FROM ${TABLE} WHERE id = '${id}'
      `);
      const [old] = (await getAdminSql().unsafe(
        `SELECT created_at > now() - interval '1 minute' AS fresh
         FROM ${TABLE} WHERE reference = 'old'`
      )) as { fresh: boolean }[];

      expect(old!.fresh).toBe(true);
    });
  });

  describe("the erasure", () => {
    const erase = (
      who: Record<string, unknown> = { phone: PHONE },
      guard = heldGuard()
    ) =>
      inTenant(TENANT_A, (tx) =>
        eraseWhatsappRecipient(
          tx,
          { tenantId: TENANT_A, legalHoldGuard: guard, ...who } as never,
          MEDIA_ENV
        )
      );

    test("cancels what waits and unlinks what was handed over", async () => {
      const waiting = await requestId({ reference: "waiting" });
      const fetching = await requestId({ reference: "fetching" });
      const delivered = await requestId({ reference: "delivered" });
      const other = await requestId({
        reference: "other",
        sender: { kind: "user_id", userId: USER_ID }
      });

      await set(fetching, "status = 'fetching', attempts = 1");
      await set(delivered, "status = 'delivered', next_attempt_at = NULL");
      const before = await row(delivered);
      const untouched = await row(other);

      expect(await erase()).toMatchObject({
        outcome: "erased",
        mediaRequests: 3
      });

      for (const id of [waiting, fetching]) {
        expect(await row(id)).toMatchObject({
          status: "cancelled",
          reason: "sender_erased",
          media_id: null,
          expected_sha256: null,
          next_attempt_at: null
        });
      }
      const after = await row(delivered);

      expect(after).toEqual({ ...before, sender_hash: after.sender_hash });
      for (const id of [waiting, fetching, delivered]) {
        expect((await row(id)).sender_hash).toStartWith(ERASED_RECIPIENT);
      }
      expect(await row(other)).toEqual(untouched);
      expect(await erase({ userId: USER_ID })).toMatchObject({
        mediaRequests: 1
      });
      expect((await row(other)).status).toBe("cancelled");
      expect(await erase()).toMatchObject({ mediaRequests: 0 });

      // Issue #2404: each erasure is listed by the keyed hashes of the number
      // or user id, never by the number.
      const listed = (await getAdminSql()`
        SELECT count(*)::int AS n,
               count(recipient_hashes)::int AS hashed,
               bool_or(recipient_hashes LIKE ${`%${PHONE.slice(1)}%`}) AS raw
        FROM awcms_executed_erasures WHERE kind = 'whatsapp_recipient'
      `) as { n: number; hashed: number; raw: boolean }[];

      expect(listed[0]).toEqual({ n: 3, hashed: 3, raw: false });
    });

    test("waits for the end of a legal hold on the requests", async () => {
      const id = await requestId();

      expect(await erase({ phone: PHONE }, heldGuard(LIFECYCLE_KEY))).toEqual({
        outcome: "held"
      });
      expect((await row(id)).status).toBe("waiting");
    });

    test("an approved data-subject request reaches them through the person's number", async () => {
      const [profile] = (await getAdminSql()`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${TENANT_A}, 'person', 'fixture') RETURNING id
      `) as { id: string }[];

      await getAdminSql()`
        INSERT INTO awcms_profile_identifiers
          (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
           masked_value)
        VALUES (${TENANT_A}, ${profile!.id}, 'whatsapp', ${PHONE}, 'h', 'm')
      `;
      const subject = {
        tenantId: TENANT_A,
        profileId: profile!.id
      } as Parameters<typeof eraseWhatsappSubject>[1];
      const blocked = () =>
        inTenant(TENANT_A, (tx) =>
          whatsappErasureBlockedBy(
            tx,
            subject,
            heldGuard(LIFECYCLE_KEY),
            MEDIA_ENV
          )
        );

      expect(await blocked()).toBeNull();
      const id = await requestId();
      expect(await blocked()).toBe("whatsapp_delivery.legal_hold");

      const withoutRing = await inTenant(TENANT_A, (tx) =>
        eraseWhatsappSubject(tx, subject, {} as NodeJS.ProcessEnv)
      );

      expect(withoutRing.notReached).toEqual([
        "whatsapp_delivery.recipient_hash_keys_unavailable"
      ]);

      const result = await inTenant(TENANT_A, (tx) =>
        eraseWhatsappSubject(tx, subject, MEDIA_ENV)
      );

      expect(result.rowsAffected).toMatchObject({
        "whatsapp_delivery.whatsapp_media_requests": 1
      });
      expect((await row(id)).status).toBe("cancelled");
    });
  });

  test("the queue purge deletes requests after eight days, unless a hold keeps them", async () => {
    const old = await requestId({ reference: "old" });
    const recent = await requestId({ reference: "recent" });
    const purge = (guard: never) =>
      purgeWhatsappQueue(getWorkerRoleSql(), TENANT_A, guard);

    await set(old, "created_at = now() - interval '8 days 1 hour'");
    await set(recent, "created_at = now() - interval '7 days 23 hours'");

    expect(await purge(heldGuard(LIFECYCLE_KEY))).toMatchObject({
      purgedMediaRequests: 0
    });
    expect(await purge(heldGuard())).toMatchObject({ purgedMediaRequests: 1 });
    expect(await row(old)).toBeUndefined();
    expect(await row(recent)).toBeDefined();
  });
});
