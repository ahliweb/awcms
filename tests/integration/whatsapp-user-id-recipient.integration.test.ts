/**
 * A reply to somebody Meta names only by a business-scoped user id (Issue
 * #2347, ADR-0133 addendum of 27 December 2026): from the signed inbound
 * webhook over the queue to the request Meta receives, and back to the status.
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

import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { type LogEntry, setLogSink } from "../../src/lib/logging/logger";
import {
  createSuppression,
  listSuppressions
} from "../../src/modules/whatsapp-delivery/application/whatsapp-consent-directory";
import { getWhatsappStatusByCorrelation } from "../../src/modules/whatsapp-delivery/application/whatsapp-enqueue";
import { eraseWhatsappRecipient } from "../../src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import { ERASED_RECIPIENT } from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import { registerWhatsappTemplate } from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";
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
  LOST,
  PHONE,
  PHONE_DIGITS,
  TENANT_A,
  TENANT_B,
  accepted,
  countRows,
  deliverMetaWebhook,
  dispatch,
  enqueue,
  fakeMeta,
  inTenant,
  inboundText,
  messageId,
  messageRow,
  metaError,
  recordApproval,
  requireWorkerRole,
  seedMetaWorld,
  senders,
  subscribe,
  type EnqueueInput,
  type MetaAnswer,
  type MetaWorld
} from "./whatsapp-meta-world";

const USER_ID = "US.13491208655302741918";
const OTHER_USER_ID = "US.13491208655302741919";
const MASKED = "US.****1918";
const TEXT = "We are open until five.";
const NOT_HELD = { isDescriptorHeld: async () => false } as never;

registerWhatsappTemplate({
  key: "ituser.reply",
  version: 1,
  purpose: "transactional",
  body: "{{text}}",
  variables: ["text"],
  multilineVariables: ["text"],
  deliveryPolicy: "at_most_once"
});
registerWhatsappTemplate({
  key: "ituser.notice",
  version: 1,
  purpose: "transactional",
  body: "Your order {{number}} is ready",
  variables: ["number"],
  providerTemplate: { name: "it2347_notice", language: "id" }
});
registerWhatsappTemplate({
  key: "ituser.offer",
  version: 1,
  purpose: "marketing",
  body: "An offer",
  variables: [],
  providerTemplate: { name: "it2347_offer", language: "id" }
});
registerWhatsappTemplate({
  key: "ituser.code",
  version: 1,
  purpose: "security",
  body: "Your code is {{code}}",
  variables: ["code"],
  secretVariables: ["code"],
  providerTemplate: { name: "it2347_code", language: "id" }
});

const suite = integrationEnabled ? describe : describe.skip;

suite("messages to a business-scoped user id (#2347)", () => {
  let world: MetaWorld;
  let callback: string;

  beforeAll(async () => {
    await setupIntegrationDatabase();
    await requireWorkerRole();
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    world = await seedMetaWorld();
    callback = await subscribe(TENANT_A, world.actorA, world.a1);
  }, 30_000);

  afterEach(() => setLogSink(null));

  const writesFirst = (userId = USER_ID) =>
    deliverMetaWebhook(
      callback,
      world.a1,
      inboundText({ from_user_id: userId })
    );

  const reply = (
    input: Partial<EnqueueInput> = {},
    options: Parameters<typeof enqueue>[2] = {}
  ) =>
    enqueue(
      TENANT_A,
      {
        templateKey: "ituser.reply",
        variables: { text: TEXT },
        recipient: { kind: "user_id", userId: USER_ID },
        senderAccountId: world.a1.id,
        ...input
      },
      options
    );

  const ban = (
    input: { userId: string } | { phone: string } = { userId: USER_ID }
  ) =>
    inTenant(TENANT_A, (tx) =>
      createSuppression(
        tx,
        TENANT_A,
        world.actorA,
        { ...input, reason: "stop_reply" },
        { env: ENV }
      )
    );

  const status = (value: Record<string, unknown>) =>
    deliverMetaWebhook(callback, world.a1, {
      statuses: [
        {
          id: "wamid.S1",
          status: "delivered",
          timestamp: String(Math.floor(Date.now() / 1000)),
          ...value
        }
      ]
    });

  describe("the reply", () => {
    test("goes to the user id Meta named, in `recipient` and with no `to`", async () => {
      await writesFirst();
      const queued = messageId(await reply());
      const meta = fakeMeta();

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls).toHaveLength(1);
      expect(meta.calls[0]!.token).toBe(world.a1.token);
      expect(meta.calls[0]!.body).toEqual({
        messaging_product: "whatsapp",
        recipient: USER_ID,
        type: "text",
        text: { preview_url: false, body: TEXT },
        biz_opaque_callback_data: queued
      });
      expect(await messageRow(queued)).toMatchObject({
        status: "sent",
        recipient_kind: "user_id",
        recipient: USER_ID,
        recipient_masked: MASKED,
        profile_id: null,
        sender_account_id: world.a1.id
      });
    });

    test("an approved template needs no window", async () => {
      await recordApproval(TENANT_A, world.a1.wabaId, {
        name: "it2347_notice",
        category: "UTILITY"
      });
      messageId(
        await reply({
          templateKey: "ituser.notice",
          variables: { number: "A-7" }
        })
      );
      const meta = fakeMeta();

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls[0]!.body).toEqual({
        messaging_product: "whatsapp",
        recipient: USER_ID,
        type: "template",
        template: {
          name: "it2347_notice",
          language: { code: "id" },
          components: [
            { type: "body", parameters: [{ type: "text", text: "A-7" }] }
          ]
        }
      });
    });

    test("a message to a number still goes out in `to` alone", async () => {
      await deliverMetaWebhook(
        callback,
        world.a1,
        inboundText({ from: PHONE_DIGITS })
      );
      const queued = messageId(
        await reply({ recipient: { kind: "address", phone: PHONE } })
      );
      const meta = fakeMeta();

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls[0]!.body.to).toBe(PHONE_DIGITS);
      expect(meta.calls[0]!.body).not.toHaveProperty("recipient");
      expect(await messageRow(queued)).toMatchObject({
        recipient_kind: "phone"
      });
    });
  });

  describe("the 24-hour window", () => {
    const refused = { status: "refused", reason: "OUTSIDE_SERVICE_WINDOW" };

    test("free text is refused when this person did not write to this number", async () => {
      expect(await reply()).toEqual(refused as never);
      await writesFirst(OTHER_USER_ID);
      expect(await reply()).toEqual(refused as never);
      // The window of the NUMBER with the same letters is another window.
      await deliverMetaWebhook(
        callback,
        world.a1,
        inboundText({ from: PHONE_DIGITS })
      );
      expect(await reply()).toEqual(refused as never);
      expect(await countRows("awcms_whatsapp_messages")).toBe(0);
      await writesFirst();
      expect((await reply()).status).toBe("queued");
      expect(await reply({ senderAccountId: world.a2.id })).toEqual(
        refused as never
      );
    });

    test("a window that closed while the message waited ends it without a call", async () => {
      await writesFirst();
      const queued = messageId(await reply());

      await getAdminSql()`
        UPDATE awcms_whatsapp_service_windows
        SET last_inbound_at = now() - interval '25 hours'
      `;
      const meta = fakeMeta();

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls).toHaveLength(0);
      expect(await messageRow(queued)).toMatchObject({
        status: "failed",
        failure_code: "outside_service_window"
      });
    });

    test("the window is found under every key of the ring", async () => {
      await writesFirst();
      const rotated = {
        ...ENV,
        WHATSAPP_RECIPIENT_HASH_KEYS: `k2:${Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7)).toString("base64")},${ENV.WHATSAPP_RECIPIENT_HASH_KEYS}`
      } as NodeJS.ProcessEnv;

      expect((await reply({}, { env: rotated })).status).toBe("queued");
      await ban();
      expect(await reply({}, { env: rotated })).toEqual({
        status: "suppressed",
        reason: "opt_out"
      });
    });
  });

  describe("a ban", () => {
    test("stops the next message", async () => {
      await writesFirst();
      expect(await ban()).toMatchObject({
        outcome: "created",
        cancelledMessages: 0,
        entry: { recipientMasked: MASKED, reason: "stop_reply" }
      });
      expect(await ban()).toMatchObject({ outcome: "already_suppressed" });
      expect(await reply()).toEqual({
        status: "suppressed",
        reason: "opt_out"
      });
      expect(await countRows("awcms_whatsapp_messages")).toBe(0);
    });

    test("cancels what waits, and only for this person of this tenant", async () => {
      await writesFirst();
      await writesFirst(OTHER_USER_ID);
      const waiting = messageId(await reply());
      const other = messageId(
        await reply({ recipient: { kind: "user_id", userId: OTHER_USER_ID } })
      );
      const foreign = await deliverMetaWebhook(
        await subscribe(TENANT_B, world.actorB, world.b1),
        world.b1,
        inboundText({ from_user_id: USER_ID })
      );
      const ofB = messageId(
        await enqueue(TENANT_B, {
          templateKey: "ituser.reply",
          variables: { text: TEXT },
          recipient: { kind: "user_id", userId: USER_ID },
          senderAccountId: world.b1.id
        })
      );

      expect(foreign).toBeDefined();
      expect(await ban()).toMatchObject({ cancelledMessages: 1 });
      expect(await messageRow(waiting)).toMatchObject({
        status: "cancelled",
        failure_code: "suppressed"
      });
      expect((await messageRow(other)).status).toBe("queued");
      expect((await messageRow(ofB)).status).toBe("queued");
      expect((await messageRow(ofB)).recipient_hash).not.toBe(
        (await messageRow(waiting)).recipient_hash
      );
    });

    test("one that arrives after the claim is seen before the send", async () => {
      await writesFirst();
      await writesFirst(OTHER_USER_ID);
      messageId(
        await reply({
          recipient: { kind: "user_id", userId: OTHER_USER_ID },
          idempotencyKey: "first"
        })
      );
      const second = messageId(await reply());
      // The pass has claimed both when the first one is being sent.
      const meta = fakeMeta(async (n) => {
        if (n === 1) {
          await getAdminSql()`
            INSERT INTO awcms_whatsapp_suppressions
              (tenant_id, recipient_hash, recipient_masked, reason)
            SELECT tenant_id, recipient_hash, recipient_masked, 'stop_reply'
            FROM awcms_whatsapp_messages WHERE id = ${second}
          `;
        }

        return accepted(n);
      });

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls.map(({ body }) => body.recipient)).toEqual([
        OTHER_USER_ID
      ]);
      expect((await messageRow(second)).status).toBe("cancelled");
    });

    test("a number and a user id are banned apart", async () => {
      await writesFirst();
      await ban({ phone: PHONE });
      expect((await reply()).status).toBe("queued");
    });

    test("a bad form writes nothing", async () => {
      expect(
        await ban({ userId: "US.ENT.11815799212886844830" })
      ).toMatchObject({ outcome: "invalid_user_id" });
      expect(
        await ban({ userId: USER_ID, phone: PHONE } as never)
      ).toMatchObject({ outcome: "invalid_user_id" });
      expect(await countRows("awcms_whatsapp_suppressions")).toBe(0);
    });
  });

  describe("what the recipient cannot be used for", () => {
    test("another sender: nothing is queued, and no other sender is tried", async () => {
      // The same account, answered for as a StarSender device.
      const starsender: typeof senders = {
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
      };
      const unsupported = {
        status: "refused",
        reason: "RECIPIENT_NOT_SUPPORTED"
      };

      // No sender named and no default: the deployment's own number.
      expect(await reply({ senderAccountId: undefined })).toEqual(
        unsupported as never
      );
      expect(
        await reply(
          {},
          {
            senders: starsender,
            env: {
              ...ENV,
              WHATSAPP_STARSENDER_ENABLED: "true"
            } as NodeJS.ProcessEnv
          }
        )
      ).toEqual(unsupported as never);
      expect(await countRows("awcms_whatsapp_messages")).toBe(0);
    });

    test("a one-time code or marketing", async () => {
      await writesFirst();
      expect(
        await reply({
          templateKey: "ituser.code",
          variables: { code: "123456" },
          expiresAt: new Date(Date.now() + 300_000)
        })
      ).toEqual({ status: "refused", reason: "RECIPIENT_NOT_SUPPORTED" });
      expect(
        await reply({ templateKey: "ituser.offer", variables: {} })
      ).toEqual({ status: "refused", reason: "RECIPIENT_NOT_SUPPORTED" });
    });

    test("anybody, while the deployment has not switched it on", async () => {
      const off = {
        ...ENV,
        WHATSAPP_USER_ID_RECIPIENTS_ENABLED: undefined
      } as unknown as NodeJS.ProcessEnv;

      await writesFirst();
      expect(await reply({}, { env: off })).toEqual({
        status: "refused",
        reason: "RECIPIENT_NOT_SUPPORTED"
      });
      expect(await countRows("awcms_whatsapp_messages")).toBe(0);

      // A number does not depend on the switch.
      await recordApproval(TENANT_A, world.a1.wabaId, {
        name: "it2347_notice",
        category: "UTILITY"
      });
      expect(
        (
          await reply(
            {
              templateKey: "ituser.notice",
              variables: { number: "17" },
              recipient: { kind: "address", phone: PHONE }
            },
            { env: off }
          )
        ).status
      ).toBe("queued");
    });

    test("an id in another form is refused, not guessed", async () => {
      for (const userId of [
        "US.ENT.11815799212886844830",
        "us.13491208655302741918",
        `US.${"1".repeat(129)}`,
        "13491208655302741918",
        `${USER_ID} `,
        `${USER_ID}\n`,
        ""
      ]) {
        expect(await reply({ recipient: { kind: "user_id", userId } })).toEqual(
          { status: "refused", reason: "RECIPIENT_INVALID" }
        );
      }
    });

    test("the table refuses what the code would refuse", async () => {
      await writesFirst();
      const queued = messageId(await reply());

      const copyOfRow = (change: Record<string, unknown>) =>
        getAdminSql()`
          INSERT INTO awcms_whatsapp_messages
          SELECT (jsonb_populate_record(m, ${{
            ...change,
            id: crypto.randomUUID(),
            idempotency_key: crypto.randomUUID()
          }}::jsonb)).*
          FROM awcms_whatsapp_messages AS m WHERE m.id = ${queued}
        `;

      await copyOfRow({});

      for (const change of [
        { recipient_kind: "email" },
        { recipient: PHONE },
        { recipient: "US.ENT.11815799212886844830" },
        { purpose: "security", expires_at: "2027-01-01T00:00:00Z" },
        {
          sender_account_id: null,
          sender_external_id: null,
          sender_container_external_id: null
        }
      ]) {
        const refused = await copyOfRow(change).then(
          () => "",
          (error: unknown) => String(error)
        );

        expect(refused, JSON.stringify(change)).toContain(
          "awcms_whatsapp_messages_recipient"
        );
      }

      let denied = "";

      try {
        await getWorkerRoleSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
          await tx`UPDATE awcms_whatsapp_messages SET recipient_kind = 'phone'`;
        });
      } catch (error) {
        denied = String(error);
      }

      expect(denied).toContain("permission denied");
    });
  });

  describe("the status after an uncertain send", () => {
    const sendAndLose = async (answer: MetaAnswer = LOST) => {
      await writesFirst();
      const queued = messageId(await reply());

      await dispatch(TENANT_A, fakeMeta(() => answer).http);

      return queued;
    };

    test("the user id alone settles the message", async () => {
      const queued = await sendAndLose();

      expect(await messageRow(queued)).toMatchObject({
        status: "failed",
        failure_code: "outcome_unknown"
      });
      await status({
        biz_opaque_callback_data: queued,
        recipient_user_id: USER_ID
      });
      expect(await messageRow(queued)).toMatchObject({
        status: "sent",
        failure_code: null,
        provider_status: "delivered",
        provider_message_id: "wamid.S1"
      });
    });

    test("a number beside it changes nothing", async () => {
      const queued = await sendAndLose();

      await status({
        biz_opaque_callback_data: queued,
        recipient_user_id: USER_ID,
        recipient_id: PHONE_DIGITS
      });
      expect((await messageRow(queued)).status).toBe("sent");
    });

    test("another user id, or only a number, settles nothing", async () => {
      const queued = await sendAndLose();

      for (const named of [
        { recipient_user_id: OTHER_USER_ID },
        { recipient_id: PHONE_DIGITS },
        {}
      ]) {
        await status({ biz_opaque_callback_data: queued, ...named });
        expect((await messageRow(queued)).status).toBe("failed");
      }
    });

    test("a message Meta accepted follows its status, unless it names somebody else", async () => {
      const queued = await sendAndLose(accepted(1));

      await status({ id: "wamid.T1", recipient_user_id: OTHER_USER_ID });
      expect((await messageRow(queued)).provider_status).toBeNull();
      await status({
        id: "wamid.T1",
        recipient_user_id: USER_ID,
        recipient_id: PHONE_DIGITS
      });
      expect((await messageRow(queued)).provider_status).toBe("delivered");
    });

    test("a message to a number is still compared by its number", async () => {
      await deliverMetaWebhook(
        callback,
        world.a1,
        inboundText({ from: PHONE_DIGITS })
      );
      const queued = messageId(
        await reply({ recipient: { kind: "address", phone: PHONE } })
      );

      await dispatch(TENANT_A, fakeMeta(() => LOST).http);
      await status({
        biz_opaque_callback_data: queued,
        recipient_user_id: USER_ID
      });
      expect((await messageRow(queued)).status).toBe("failed");
      await status({
        biz_opaque_callback_data: queued,
        recipient_user_id: USER_ID,
        recipient_id: PHONE_DIGITS
      });
      expect((await messageRow(queued)).status).toBe("sent");
    });
  });

  test("Meta refusing the kind of recipient ends the message and bans nobody", async () => {
    await writesFirst();
    const queued = messageId(await reply());

    await dispatch(
      TENANT_A,
      fakeMeta(() =>
        metaError(131062, `Recipient ${USER_ID} is not supported.`)
      ).http
    );

    expect(await messageRow(queued)).toMatchObject({
      status: "failed",
      failure_code: "recipient_not_supported"
    });
    expect(await countRows("awcms_whatsapp_suppressions")).toBe(0);
  });

  test("the whole id is in the message row and nowhere else", async () => {
    const logged: LogEntry[] = [];
    const lettered = "ID.abcDEF123xyzQ789";

    setLogSink((entry) => logged.push(entry));
    await writesFirst(lettered);
    const queued = messageId(
      await reply({
        recipient: { kind: "user_id", userId: lettered },
        correlationId: "canary-2347"
      })
    );

    // Meta's own error text names the person.
    await dispatch(
      TENANT_A,
      fakeMeta(() => metaError(100, `Recipient ${lettered} is wrong`)).http
    );
    await status({
      biz_opaque_callback_data: queued,
      recipient_user_id: lettered,
      recipient_id: PHONE_DIGITS
    });
    await ban({ userId: lettered });

    const answers = await inTenant(TENANT_A, async (tx) => [
      await getWhatsappStatusByCorrelation(tx, TENANT_A, "canary-2347"),
      await listSuppressions(tx, TENANT_A)
    ]);
    const stored: string[] = [];
    const tables = (await getAdminSql()`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND (table_name LIKE 'awcms_whatsapp%'
             OR table_name LIKE 'awcms_domain_event%'
             OR table_name LIKE 'awcms_audit%')
    `) as { table_name: string }[];

    for (const { table_name } of tables) {
      const rows = (await getAdminSql().unsafe(
        `SELECT to_jsonb(t)::text AS row FROM ${table_name} t`
      )) as { row: string }[];

      for (const { row } of rows) {
        if (row.includes(lettered)) stored.push(table_name);
        // The number of a status is never written, least of all beside the id.
        expect(row, table_name).not.toContain(PHONE_DIGITS);
      }
    }

    expect(stored).toEqual(["awcms_whatsapp_messages"]);
    expect(String((await messageRow(queued)).last_error)).not.toContain(
      lettered
    );
    expect(tables.length).toBeGreaterThan(6);
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([logged, answers])).not.toContain(lettered);
    expect(JSON.stringify(answers)).toContain("ID.****Q789");
  });

  describe("the erasure", () => {
    const erase = (input: Record<string, unknown> = { userId: USER_ID }) =>
      inTenant(TENANT_A, (tx) =>
        eraseWhatsappRecipient(
          tx,
          {
            tenantId: TENANT_A,
            legalHoldGuard: NOT_HELD,
            ...input
          } as never,
          ENV
        )
      );

    test("reaches the messages, the window and the masked form of the ban, and keeps the ban", async () => {
      await writesFirst();
      await writesFirst(OTHER_USER_ID);
      const queued = messageId(await reply());
      const other = messageId(
        await reply({ recipient: { kind: "user_id", userId: OTHER_USER_ID } })
      );

      await inTenant(TENANT_A, async (tx) => {
        await tx`
          INSERT INTO awcms_whatsapp_suppressions
            (tenant_id, recipient_hash, recipient_masked, reason)
          SELECT tenant_id, recipient_hash, recipient_masked, 'stop_reply'
          FROM awcms_whatsapp_messages WHERE id = ${queued}
        `;
      });

      expect(await erase()).toMatchObject({
        outcome: "erased",
        messages: 1,
        cancelled: 1,
        suppressions: 1,
        serviceWindows: 1
      });
      expect(await messageRow(queued)).toMatchObject({
        status: "cancelled",
        recipient_kind: "user_id",
        recipient: ERASED_RECIPIENT,
        recipient_masked: ERASED_RECIPIENT,
        recipient_hash: ERASED_RECIPIENT
      });
      expect((await messageRow(other)).recipient).toBe(OTHER_USER_ID);
      await writesFirst();
      expect(await reply()).toEqual({
        status: "suppressed",
        reason: "opt_out"
      });
    });

    test("a send under way keeps nothing about the person", async () => {
      await writesFirst();
      const queued = messageId(await reply());
      const meta = fakeMeta(async () => {
        expect(await erase()).toMatchObject({ outcomeUnknown: 1 });

        return metaError(100, `Recipient ${USER_ID} is wrong`);
      });

      await dispatch(TENANT_A, meta.http);

      expect(meta.calls).toHaveLength(1);
      const row = await messageRow(queued);

      expect(row).toMatchObject({
        status: "failed",
        failure_code: "outcome_unknown"
      });
      expect(JSON.stringify(row)).not.toContain(USER_ID);
    });

    test("exactly one of number and user id, in its own form", async () => {
      for (const input of [
        { userId: "US.ENT.11815799212886844830" },
        { userId: PHONE },
        { userId: USER_ID, phone: PHONE }
      ]) {
        expect(await erase(input)).toEqual({ outcome: "invalid_user_id" });
      }

      expect(await erase({ phone: USER_ID })).toEqual({
        outcome: "invalid_phone"
      });
      expect(await countRows("awcms_audit_events")).toBe(0);
    });
  });
});
