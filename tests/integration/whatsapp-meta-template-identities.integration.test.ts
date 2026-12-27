/**
 * The name a template has at Meta, per WhatsApp Business Account (Issue #2254,
 * `sql/1060`): which name goes out, that nothing goes out under one that is not
 * approved, and who may read and write the table.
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runMetaEnablementPreflight } from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-preflight";
import {
  listMetaTemplateIdentities,
  removeMetaTemplateIdentity,
  setMetaTemplateIdentity
} from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-template-identities";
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
  TENANT_A,
  TENANT_B,
  countRows,
  deliverMetaWebhook,
  dispatch,
  enqueue,
  fakeMeta,
  inTenant,
  inboundText,
  messageId,
  messageRow,
  PHONE_DIGITS,
  recordApproval,
  requireWorkerRole,
  seedMetaWorld,
  senders,
  subscribe,
  type MetaNumber,
  type MetaWorld
} from "./whatsapp-meta-world";

const code = {
  version: 1,
  purpose: "security" as const,
  body: "Your code is {{code}}",
  variables: ["code"],
  secretVariables: ["code"]
};
const text = {
  version: 1,
  purpose: "transactional" as const,
  body: "{{text}}",
  variables: ["text"]
};

registerWhatsappTemplate({
  ...code,
  key: "itnames.code",
  providerTemplate: { name: "declared_code", language: "id" }
});
registerWhatsappTemplate({ ...text, key: "itnames.undeclared" });
registerWhatsappTemplate({
  ...text,
  key: "itnames.multiline",
  multilineVariables: ["text"]
});
registerWhatsappTemplate({
  ...text,
  key: "itnames.file",
  deliveryPolicy: "at_most_once",
  attachment: "required"
});
registerWhatsappTemplate({
  ...code,
  key: "itnames.two_secrets",
  variables: ["code", "other"],
  secretVariables: ["code", "other"]
});

const suite = integrationEnabled ? describe : describe.skip;

suite("the Meta name of a template per WABA (#2254)", () => {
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
  }, 30_000);

  const setName = (
    tenantId: string,
    number: MetaNumber,
    name: string,
    options: { templateKey?: string; language?: string } = {}
  ) =>
    inTenant(tenantId, (tx) =>
      setMetaTemplateIdentity(
        tx,
        tenantId,
        tenantId === TENANT_A ? world.actorA : world.actorB,
        {
          containerAccountId: number.wabaAccountId,
          templateKey: options.templateKey ?? "itnames.code",
          name,
          language: options.language ?? "id"
        }
      )
    );
  const approve = (tenantId: string, number: MetaNumber, name: string) =>
    recordApproval(tenantId, number.wabaId, {
      name,
      category: "AUTHENTICATION"
    });
  const enqueueCode = (tenantId: string, number: MetaNumber) =>
    enqueue(tenantId, {
      templateKey: "itnames.code",
      variables: { code: "493817" },
      senderAccountId: number.id,
      expiresAt: new Date(Date.now() + 5 * 60_000)
    });
  const namesSent = (meta: ReturnType<typeof fakeMeta>) =>
    meta.calls.map(
      (call) => (call.body.template as { name: string } | undefined)?.name
    );
  const NOT_APPROVED = {
    status: "refused",
    reason: "TEMPLATE_NOT_APPROVED"
  } as const;

  test("each tenant and each WABA sends its own name; without one the declared name goes out", async () => {
    expect((await setName(TENANT_A, world.a1, "first_code")).outcome).toBe(
      "set"
    );
    expect((await setName(TENANT_B, world.b1, "third_code")).outcome).toBe(
      "set"
    );
    await approve(TENANT_A, world.a1, "first_code");
    await approve(TENANT_A, world.a2, "declared_code");
    await approve(TENANT_B, world.b1, "third_code");

    for (const [tenantId, number, name] of [
      [TENANT_A, world.a1, "first_code"],
      [TENANT_A, world.a2, "declared_code"],
      [TENANT_B, world.b1, "third_code"]
    ] as const) {
      const meta = fakeMeta();

      messageId(await enqueueCode(tenantId, number));
      await dispatch(tenantId, meta.http);

      expect(namesSent(meta), number.wabaId).toEqual([name]);
      expect(meta.calls[0]!.token).toBe(number.token);
    }
  });

  test("a name that is not approved is never replaced by the declared one", async () => {
    await approve(TENANT_A, world.a1, "declared_code");
    // Approved, but on the other WABA of the same tenant.
    await approve(TENANT_A, world.a2, "first_code");
    await setName(TENANT_A, world.a1, "first_code");

    expect(await enqueueCode(TENANT_A, world.a1)).toEqual(NOT_APPROVED);
    expect(await countRows("awcms_whatsapp_messages")).toBe(0);
  });

  test("the name is read again before the send: a corrected one helps, a wrong or removed one stops the message", async () => {
    await approve(TENANT_A, world.a1, "first_code");
    await approve(TENANT_A, world.a1, "second_code");
    await setName(TENANT_A, world.a1, "first_code");

    const corrected = messageId(await enqueueCode(TENANT_A, world.a1));

    await setName(TENANT_A, world.a1, "second_code");

    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);
    expect(namesSent(meta)).toEqual(["second_code"]);
    expect((await messageRow(corrected)).status).toBe("sent");

    for (const change of [
      () => setName(TENANT_A, world.a1, "unapproved_code"),
      () =>
        inTenant(TENANT_A, (tx) =>
          removeMetaTemplateIdentity(tx, TENANT_A, {
            containerAccountId: world.a1.wabaAccountId,
            templateKey: "itnames.code"
          })
        )
    ]) {
      await setName(TENANT_A, world.a1, "first_code");

      const stopped = messageId(await enqueueCode(TENANT_A, world.a1));
      const silent = fakeMeta();

      await change();
      await dispatch(TENANT_A, silent.http);

      expect(silent.calls).toHaveLength(0);
      expect(await messageRow(stopped)).toMatchObject({
        status: "failed",
        failure_code: "template_not_approved"
      });
    }
  });

  test("a template without a declared name becomes a Meta template with one, also inside an open window", async () => {
    const token = await subscribe(TENANT_A, world.actorA, world.a1);
    const send = () =>
      enqueue(TENANT_A, {
        templateKey: "itnames.undeclared",
        variables: { text: "Hello" },
        senderAccountId: world.a1.id
      });

    expect(await send()).toEqual({
      status: "refused",
      reason: "OUTSIDE_SERVICE_WINDOW"
    });
    await setName(TENANT_A, world.a1, "plain_notice", {
      templateKey: "itnames.undeclared",
      language: "en_US"
    });
    await deliverMetaWebhook(
      token,
      world.a1,
      inboundText({ from: PHONE_DIGITS })
    );
    expect(await send()).toEqual(NOT_APPROVED);
    await recordApproval(TENANT_A, world.a1.wabaId, {
      name: "plain_notice",
      language: "en_US",
      category: "UTILITY"
    });
    messageId(await send());

    const meta = fakeMeta();

    await dispatch(TENANT_A, meta.http);
    expect(meta.calls[0]!.body).toMatchObject({
      type: "template",
      template: { name: "plain_notice", language: { code: "en_US" } }
    });
  });

  test("the preflight names the template the dispatcher will use", async () => {
    await approve(TENANT_A, world.a1, "first_code");
    await setName(TENANT_A, world.a1, "first_code");
    await approve(TENANT_A, world.a2, "second_code");
    await setName(TENANT_A, world.a2, "second_code");
    messageId(await enqueueCode(TENANT_A, world.a1));
    messageId(await enqueueCode(TENANT_A, world.a2));

    const preflight = () =>
      withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
        runMetaEnablementPreflight(tx, TENANT_A, { senders })
      );

    expect((await preflight()).findings).toEqual([]);

    // Each name is approved on the OTHER account of the tenant only.
    await setName(TENANT_A, world.a1, "second_code");
    await setName(TENANT_A, world.a2, "first_code");

    const { findings } = await preflight();

    expect(findings).toHaveLength(2);

    for (const [number, name] of [
      [world.a1, "second_code"],
      [world.a2, "first_code"]
    ] as const) {
      expect(findings).toContainEqual(
        expect.objectContaining({
          kind: "pending_blocked",
          accountId: number.id,
          templateKey: "itnames.code",
          reason: "TEMPLATE_NOT_APPROVED",
          providerTemplate: { name, language: "id" }
        })
      );
    }
  });

  test("a template Meta could not carry gets no name, and one stored for it is ignored", async () => {
    for (const templateKey of [
      "itnames.multiline",
      "itnames.file",
      "itnames.two_secrets"
    ]) {
      expect(
        await setName(TENANT_A, world.a1, "some_name", { templateKey }),
        templateKey
      ).toEqual({ outcome: "template_not_supported" });
    }

    expect(
      await setName(TENANT_A, world.a1, "some_name", {
        templateKey: "itnames.unknown"
      })
    ).toEqual({ outcome: "template_unknown" });
    expect(await setName(TENANT_A, world.b1, "some_name")).toEqual({
      outcome: "container_not_found"
    });
    // The number, not its WhatsApp Business Account.
    expect(
      await setName(
        TENANT_A,
        { ...world.a1, wabaAccountId: world.a1.id },
        "some_name"
      )
    ).toEqual({ outcome: "container_not_found" });
    expect(await countRows("awcms_whatsapp_meta_template_identities")).toBe(0);

    // The template took multi-line text only after its name was stored.
    await getAdminSql()`
      INSERT INTO awcms_whatsapp_meta_template_identities
        (tenant_id, waba_external_id, template_key, template_name, language)
      VALUES (${TENANT_A}, ${world.a1.wabaId}, 'itnames.multiline',
              'some_name', 'id')
    `;
    await recordApproval(TENANT_A, world.a1.wabaId, {
      name: "some_name",
      category: "UTILITY"
    });
    expect(
      await enqueue(TENANT_A, {
        templateKey: "itnames.multiline",
        variables: { text: "Hello" },
        senderAccountId: world.a1.id
      })
    ).toEqual({ status: "refused", reason: "OUTSIDE_SERVICE_WINDOW" });
    expect(
      (
        await inTenant(TENANT_A, (tx) =>
          listMetaTemplateIdentities(tx, TENANT_A)
        )
      ).items
    ).toMatchObject([{ templateKey: "itnames.multiline", sendable: false }]);
  });

  test("the list says what is recorded for a name and whether it can be sent", async () => {
    await setName(TENANT_A, world.a1, "first_code");
    await setName(TENANT_B, world.b1, "third_code");

    const list = async () =>
      (
        await inTenant(TENANT_A, (tx) =>
          listMetaTemplateIdentities(tx, TENANT_A)
        )
      ).items.map(({ name, approval, sendable }) => ({
        name,
        approval,
        sendable
      }));

    expect(await list()).toEqual([
      { name: "first_code", approval: null, sendable: false }
    ]);

    for (const [category, sendable] of [
      ["UTILITY", false],
      ["AUTHENTICATION", true]
    ] as const) {
      await recordApproval(TENANT_A, world.a1.wabaId, {
        name: "first_code",
        category
      });
      expect(await list()).toEqual([
        {
          name: "first_code",
          approval: { providerStatus: "APPROVED", category },
          sendable
        }
      ]);
    }
  });

  test("another tenant reads and writes nothing, and a job only reads", async () => {
    await setName(TENANT_A, world.a1, "first_code");

    const table = "awcms_whatsapp_meta_template_identities";
    const insert = (tx: Bun.SQL) => tx`
      INSERT INTO awcms_whatsapp_meta_template_identities
        (tenant_id, waba_external_id, template_key, template_name, language)
      VALUES (${TENANT_A}, 'other', 'itnames.code', 'other', 'id')
    `;
    const update = (tx: Bun.SQL) => tx`
      UPDATE awcms_whatsapp_meta_template_identities
      SET template_name = 'other' RETURNING id
    `;
    const remove = (tx: Bun.SQL) => tx`
      DELETE FROM awcms_whatsapp_meta_template_identities RETURNING id
    `;
    const outcome = async (work: Promise<unknown>) => {
      try {
        return await work;
      } catch (error) {
        return (error as Error).message;
      }
    };

    expect(
      await inTenant(TENANT_B, async (tx) => [
        ...(await tx.unsafe(`SELECT id FROM ${table}`)),
        ...((await update(tx)) as unknown[]),
        ...((await remove(tx)) as unknown[])
      ])
    ).toEqual([]);
    expect(
      await outcome(inTenant(TENANT_B, async (tx) => await insert(tx)))
    ).toContain("row-level security");

    const asJob = (run: (tx: Bun.SQL) => Promise<unknown>) =>
      outcome(
        withTenantOrThrow(getWorkerRoleSql(), TENANT_A, async (tx) => run(tx))
      );

    expect(
      await asJob(
        async (tx) => (await tx.unsafe(`SELECT id FROM ${table}`)).length
      )
    ).toBe(1);

    for (const write of [insert, update, remove]) {
      expect(await asJob(async (tx) => await write(tx))).toContain(
        "permission denied"
      );
    }

    expect(await countRows(table)).toBe(1);
  });
});
