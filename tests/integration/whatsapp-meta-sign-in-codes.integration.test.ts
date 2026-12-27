/**
 * One-time codes through a tenant-owned Meta number (Issue #2254, ADR-0133
 * addendum of 27 December 2026), from enqueue to the request Meta receives.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import { registerWhatsappTemplate } from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";
import { createMetaCloudWhatsappProvider } from "../../src/modules/whatsapp-delivery/infrastructure/meta-cloud-provider";
import {
  getWorkerRoleSql,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  ENV,
  PHONE_DIGITS,
  TENANT_A,
  accepted,
  countRows,
  deliverMetaWebhook,
  dispatch,
  enqueue,
  fakeMeta,
  inboundText,
  messageId,
  messageRow,
  metaError,
  recordApproval,
  requireWorkerRole,
  seedMetaWorld,
  subscribe,
  type MetaWorld
} from "./whatsapp-meta-world";

const security = {
  version: 1,
  purpose: "security" as const,
  body: "Your code is {{code}}, valid for {{minutes}} minutes",
  variables: ["minutes", "code"],
  secretVariables: ["code"]
};

registerWhatsappTemplate({
  ...security,
  key: "itcode.code",
  providerTemplate: { name: "it2254_code", language: "id" }
});
registerWhatsappTemplate({ ...security, key: "itcode.code_without_identity" });
registerWhatsappTemplate({
  ...security,
  key: "itcode.two_secrets",
  secretVariables: ["code", "minutes"],
  providerTemplate: { name: "it2254_code", language: "id" }
});

// Not a one-time code: a secret of another kind, with its name in the text.
registerWhatsappTemplate({
  key: "itcode.voucher",
  version: 1,
  purpose: "transactional",
  body: "Hello {{name}}, your voucher is {{voucher}}",
  variables: ["name", "voucher"],
  secretVariables: ["voucher"],
  providerTemplate: { name: "it2254_voucher", language: "id" }
});

const CODE = "493817";
const suite = integrationEnabled ? describe : describe.skip;

suite("one-time codes through a tenant-owned Meta number (#2254)", () => {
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
    resetProviderCircuitBreakersForTests();
    world = await seedMetaWorld();
    await recordApproval(TENANT_A, world.a1.wabaId, {
      name: "it2254_code",
      category: "AUTHENTICATION"
    });
  }, 30_000);

  const enqueueCode = (
    templateKey = "itcode.code",
    variables: Record<string, string> = { code: CODE, minutes: "5" }
  ) =>
    enqueue(TENANT_A, {
      templateKey,
      variables,
      senderAccountId: world.a1.id,
      expiresAt: new Date(Date.now() + 5 * 60_000)
    });

  test("Meta gets the code in the body and in the button, and nothing else of the message", async () => {
    const queued = messageId(await enqueueCode());
    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);

    expect(meta.calls).toHaveLength(1);
    expect(meta.calls[0]!.body).toEqual({
      messaging_product: "whatsapp",
      to: PHONE_DIGITS,
      type: "template",
      template: {
        name: "it2254_code",
        language: { code: "id" },
        components: [
          { type: "body", parameters: [{ type: "text", text: CODE }] },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: CODE }]
          }
        ]
      }
    });
    expect(await messageRow(queued)).toMatchObject({
      status: "sent",
      body: "",
      variables: {}
    });
  });

  test("a code Meta cannot carry is refused before it is queued", async () => {
    expect(
      await enqueueCode("itcode.code", { code: "1".repeat(16), minutes: "5" })
    ).toEqual({ status: "refused", reason: "TEXT_TOO_LONG" });
    expect(await enqueueCode("itcode.two_secrets")).toEqual({
      status: "refused",
      reason: "TEMPLATE_NOT_APPROVED"
    });
    expect(await countRows("awcms_whatsapp_messages")).toBe(0);
    expect(
      (await enqueueCode("itcode.code", { code: "1".repeat(15), minutes: "5" }))
        .status
    ).toBe("queued");
  });

  test("an open 24-hour window does not turn a code into free text", async () => {
    const token = await subscribe(TENANT_A, world.actorA, world.a1);

    expect(
      (
        await deliverMetaWebhook(
          token,
          world.a1,
          inboundText({ from: PHONE_DIGITS })
        )
      ).kind
    ).toBe("accepted");
    expect(await enqueueCode("itcode.code_without_identity")).toEqual({
      status: "refused",
      reason: "TEMPLATE_NOT_APPROVED"
    });
    expect(await countRows("awcms_whatsapp_messages")).toBe(0);
  });

  test("a waiting code whose template lost its name at Meta is not sent as free text, also inside the window", async () => {
    const token = await subscribe(TENANT_A, world.actorA, world.a1);
    const queued = messageId(await enqueueCode());
    const meta = fakeMeta();

    await deliverMetaWebhook(
      token,
      world.a1,
      inboundText({ from: PHONE_DIGITS })
    );
    // As after a release that took the name out of the template.
    await getAdminSql()`
      UPDATE awcms_whatsapp_messages
      SET template_key = 'itcode.code_without_identity' WHERE id = ${queued}
    `;
    await dispatch(TENANT_A, meta.http);

    expect(meta.calls).toHaveLength(0);
    expect(await messageRow(queued)).toMatchObject({
      status: "failed",
      failure_code: "template_not_approved",
      body: ""
    });
  });

  test("an empty code is queued and ends without a call", async () => {
    const queued = messageId(
      await enqueueCode("itcode.code", { code: "", minutes: "5" })
    );
    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);

    expect(meta.calls).toHaveLength(0);
    expect(await messageRow(queued)).toMatchObject({
      status: "failed",
      failure_code: "authentication_code_invalid"
    });
  });

  test("a secret of another kind keeps all its parameters, its length and no button", async () => {
    const voucher = "V".repeat(20);

    await recordApproval(TENANT_A, world.a1.wabaId, {
      name: "it2254_voucher",
      category: "UTILITY"
    });
    const queued = messageId(
      await enqueueCode("itcode.voucher", { name: "Sari", voucher })
    );
    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);

    expect(meta.calls.map(({ body }) => body)).toEqual([
      {
        messaging_product: "whatsapp",
        to: PHONE_DIGITS,
        type: "template",
        template: {
          name: "it2254_voucher",
          language: { code: "id" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: "Sari" },
                { type: "text", text: voucher }
              ]
            }
          ]
        }
      }
    ]);
    expect((await messageRow(queued)).status).toBe("sent");
  });

  test("no usable approval: refused at enqueue, and terminal without a call when it is lost afterwards", async () => {
    for (const lost of [
      { category: "AUTHENTICATION", status: "PENDING" },
      { category: "AUTHENTICATION", status: "PAUSED" },
      { category: "UTILITY", status: "APPROVED" }
    ] as const) {
      const queued = messageId(await enqueueCode());
      const meta = fakeMeta();

      await recordApproval(TENANT_A, world.a1.wabaId, {
        name: "it2254_code",
        ...lost
      });
      expect(await enqueueCode(), JSON.stringify(lost)).toEqual({
        status: "refused",
        reason: "TEMPLATE_NOT_APPROVED"
      });
      await dispatch(TENANT_A, meta.http);

      expect(meta.calls).toHaveLength(0);
      expect(await messageRow(queued)).toMatchObject({
        status: "failed",
        failure_code: "template_not_approved",
        body: ""
      });
      await recordApproval(TENANT_A, world.a1.wabaId, {
        name: "it2254_code",
        category: "AUTHENTICATION"
      });
    }
  });

  test("the deployment's own Meta number sends the button too, and never a code that is too long", async () => {
    const send = async (templateKey: string, code: string) => {
      const queued = messageId(
        await enqueue(TENANT_A, {
          templateKey,
          variables: { code, minutes: "5" },
          expiresAt: new Date(Date.now() + 5 * 60_000)
        })
      );
      const meta = fakeMeta();

      await dispatchWhatsappQueue(getWorkerRoleSql(), TENANT_A, {
        env: ENV,
        now: new Date(Date.now() + 1000),
        resolveProvider: () =>
          createMetaCloudWhatsappProvider({
            accessToken: "deployment-token",
            phoneNumberId: "1110000000009",
            apiVersion: "v21.0",
            timeoutMs: 1000,
            http: meta.http
          })
      });

      return { calls: meta.calls, row: await messageRow(queued) };
    };
    const sent = await send("itcode.code", CODE);

    expect(sent.row.status).toBe("sent");
    expect(sent.calls[0]!.body.template).toMatchObject({
      components: [
        { type: "body", parameters: [{ type: "text", text: CODE }] },
        { type: "button", parameters: [{ type: "text", text: CODE }] }
      ]
    });

    for (const [templateKey, code, failureCode] of [
      ["itcode.code", "1".repeat(16), "authentication_code_invalid"],
      ["itcode.two_secrets", CODE, "template_not_approved"]
    ] as const) {
      const refused = await send(templateKey, code);

      expect(refused.calls).toHaveLength(0);
      expect(refused.row).toMatchObject({
        status: "failed",
        failure_code: failureCode
      });
    }
  });

  test("a refused parameter (131009) ends the message and bans nobody; an unreachable number (131026) still does", async () => {
    const refused = messageId(await enqueueCode());

    await dispatch(TENANT_A, fakeMeta(() => metaError(131009)).http);

    expect(await messageRow(refused)).toMatchObject({
      status: "failed",
      failure_code: "rejected",
      last_error: "Provider reported rejected."
    });
    expect(await countRows("awcms_whatsapp_suppressions")).toBe(0);
    expect((await enqueueCode()).status).toBe("queued");

    await dispatch(
      TENANT_A,
      fakeMeta((n) => (n === 1 ? metaError(131026) : accepted(n))).http
    );

    expect(await countRows("awcms_whatsapp_suppressions")).toBe(1);
    expect(await enqueueCode()).toEqual({
      status: "suppressed",
      reason: "hard_failure"
    });
  });
});
