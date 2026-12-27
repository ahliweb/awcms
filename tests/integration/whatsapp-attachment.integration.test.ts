/**
 * A WhatsApp reply can carry one file (Issue #2342, ADR-0133 addendum).
 *
 * Everything is the real code (enqueue, dispatcher as `awcms_worker`, Meta
 * adapter, erasure) against PostgreSQL. Only the network is replaced, by a fake
 * Meta that counts uploads and messages apart, and the module that owns the
 * file, by a source that counts how often it was asked.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test
} from "bun:test";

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
import { type LogEntry, setLogSink } from "../../src/lib/logging/logger";
import type { ModuleWhatsappAttachmentSource } from "../../src/modules/_shared/whatsapp-attachment-contract";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { dispatchWhatsappAttachments } from "../../src/modules/whatsapp-delivery/application/whatsapp-attachment-run";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import {
  cancelWhatsappByCorrelation,
  enqueueWhatsappMessage
} from "../../src/modules/whatsapp-delivery/application/whatsapp-enqueue";
import { eraseWhatsappRecipient } from "../../src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import {
  buildRecipientHashes,
  parseRecipientHashKeys
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import {
  registerWhatsappTemplate,
  resetWhatsappTemplatesForTests,
  type WhatsappTemplateDefinition
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";
import type {
  WhatsappHttpClient,
  WhatsappMediaHttpClient
} from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";
import { buildWhatsappSenderProvider } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-sender-providers";

const TENANT_A = "a2342000-0000-4000-8000-00000000000a";
const PHONE = "+6281234567890";
const FILE_NAME = "Quotation for Sari.pdf";
const REFERENCE = "file-7f3a";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");

const secretRing = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(17)}`
} as unknown as NodeJS.ProcessEnv);

if (!secretRing.ok) throw new Error(secretRing.reason);

const store = createKeyRingSecretStore(() => secretRing);
const ENV = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_ATTACHMENTS_ENABLED: "true",
  WHATSAPP_PROVIDER: "log",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${bytes(13)}`,
  WHATSAPP_RATE_PER_RECIPIENT_PER_HOUR: "1000",
  WHATSAPP_RATE_PER_TENANT_PER_HOUR: "100000"
} as unknown as NodeJS.ProcessEnv;
const CA_ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const recipientRing = parseRecipientHashKeys(ENV);

if (!recipientRing.ok) throw new Error("recipient ring");

const ring = recipientRing;
const hashes = buildRecipientHashes(TENANT_A, PHONE, ring);
const senders = createChannelAccountPortAdapter({ env: CA_ENV });
const credentials = createChannelSenderCredentialAdapter({
  store,
  env: CA_ENV
});

const REPLY_TEMPLATE: WhatsappTemplateDefinition = {
  key: "it_file.reply",
  version: 1,
  purpose: "transactional",
  body: "{{text}}",
  variables: ["text"],
  multilineVariables: ["text"],
  deliveryPolicy: "at_most_once",
  attachment: "required"
};
const TEXT_TEMPLATE: WhatsappTemplateDefinition = {
  key: "it_file.text",
  version: 1,
  purpose: "transactional",
  body: "{{text}}",
  variables: ["text"],
  deliveryPolicy: "at_most_once"
};

function registerTemplates(
  reply: WhatsappTemplateDefinition = REPLY_TEMPLATE
): void {
  resetWhatsappTemplatesForTests();
  registerWhatsappTemplate(reply);
  registerWhatsappTemplate(TEXT_TEMPLATE);
}

const PDF = new TextEncoder().encode("%PDF-1.7\nquotation\n%%EOF\n");
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const sha256 = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");
const PDF_ATTACHMENT = {
  source: "it_file.store",
  reference: REFERENCE,
  mimeType: "application/pdf" as const,
  sizeBytes: PDF.byteLength,
  sha256: sha256(PDF),
  displayName: FILE_NAME,
  scannedClean: true as const
};

/** The module that owns the file. It counts how often it was asked. */
function fakeSource(
  fetch: ModuleWhatsappAttachmentSource["fetch"] = async () => PDF
) {
  const asked: { tenantId: string; reference: string; maxBytes: number }[] = [];
  const source: ModuleWhatsappAttachmentSource = {
    key: "it_file.store",
    description: "Test files.",
    fetch: (input) => {
      asked.push({
        tenantId: input.tenantId,
        reference: input.reference,
        maxBytes: input.maxBytes
      });

      return fetch(input);
    }
  };

  return { asked, declared: [{ moduleKey: "it_file", source }] };
}

const runtime = () => getRuntimeSql();
const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(runtime(), tenantId, fn);

let sequence = 0;
const nextKey = () => `k2342-${(sequence += 1)}`;

type MetaNumber = {
  id: string;
  phoneNumberId: string;
  wabaAccountId: string | null;
  wabaId: string | null;
  token: string;
};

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

type Attachment = Parameters<typeof enqueueWhatsappMessage>[1]["attachment"];

function enqueue(
  over: Partial<Parameters<typeof enqueueWhatsappMessage>[1]> = {},
  env: NodeJS.ProcessEnv = ENV,
  senderPort: typeof senders = senders
) {
  return inTenant(over.tenantId ?? TENANT_A, (tx) =>
    enqueueWhatsappMessage(
      tx,
      {
        tenantId: TENANT_A,
        templateKey: "it_file.reply",
        variables: { text: "Here is the quotation." },
        recipient: { kind: "address", phone: PHONE },
        idempotencyKey: nextKey(),
        attachment: PDF_ATTACHMENT,
        ...over
      },
      { env, senders: senderPort, attachmentSources: fakeSource().declared }
    )
  );
}

type Answer = Awaited<ReturnType<WhatsappHttpClient>>;
const json = (status: number, body: unknown): Answer => ({
  ok: true,
  status,
  body: JSON.stringify(body)
});
/** A time-out, or a connection lost after the request left. */
const LOST: Answer = {
  ok: false,
  reason: "outbound request refused: request_failed"
};

/** The real Meta adapter over a fake Meta. A message is what a person sees; an upload is not. */
function fakeMeta(
  over: {
    upload?: (n: number) => Answer | Promise<Answer>;
    message?: (n: number) => Answer | Promise<Answer>;
  } = {}
) {
  const messages: Record<string, unknown>[] = [];
  const uploads: { url: string; contentType: string; text: string }[] = [];
  const deleted: string[] = [];
  const http: WhatsappHttpClient = async (_url, request) => {
    messages.push(JSON.parse(request.body) as Record<string, unknown>);

    return (
      over.message?.(messages.length) ??
      json(200, { messages: [{ id: `wamid.T${messages.length}` }] })
    );
  };
  const mediaHttp: WhatsappMediaHttpClient = async (url, request) => {
    if (request.method === "DELETE") {
      deleted.push(url.split("/").at(-1)!);

      return json(200, { success: true });
    }

    uploads.push({
      url,
      contentType: request.headers["Content-Type"] ?? "",
      text: new TextDecoder().decode(request.body)
    });

    return (
      over.upload?.(uploads.length) ??
      json(200, { id: `90000000${uploads.length}` })
    );
  };

  return { messages, uploads, deleted, http, mediaHttp };
}

type Meta = ReturnType<typeof fakeMeta>;

const dispatchOptions = (meta: Meta, minutes = 0) => ({
  env: ENV,
  senders,
  credentials,
  now: new Date(Date.now() + 1000 + minutes * 60_000),
  buildSenderProvider: (
    input: Parameters<typeof buildWhatsappSenderProvider>[0]
  ) =>
    buildWhatsappSenderProvider({
      ...input,
      http: meta.http,
      mediaHttp: meta.mediaHttp
    })
});

/** One whole attachment run of the job, `minutes` from now. */
const run = (
  meta: Meta,
  source = fakeSource(),
  minutes = 0,
  over: Partial<Parameters<typeof dispatchWhatsappAttachments>[2]> = {}
) =>
  dispatchWhatsappAttachments(getWorkerRoleSql(), [TENANT_A], {
    ...dispatchOptions(meta, minutes),
    attachmentSources: source.declared,
    ...over
  });

async function row(id: string) {
  return (
    (await getAdminSql()`
      SELECT * FROM awcms_whatsapp_messages WHERE id = ${id}
    `) as Record<string, unknown>[]
  )[0]!;
}

const messageId = (result: { status: string }) =>
  (result as unknown as { messageId: string }).messageId;

/** The person wrote to this number `hoursAgo`, which opens Meta's 24-hour window. */
async function openWindow(
  number: MetaNumber,
  hoursAgo = 1,
  tenantId = TENANT_A
): Promise<void> {
  const admin = getAdminSql();
  const { primary } = buildRecipientHashes(tenantId, PHONE, ring);

  await admin`
    DELETE FROM awcms_whatsapp_service_windows WHERE tenant_id = ${tenantId}
  `;
  await admin`
    INSERT INTO awcms_whatsapp_service_windows
      (tenant_id, sender_account_id, recipient_hash, last_inbound_at)
    VALUES (${tenantId}, ${number.id}, ${primary},
            now() - make_interval(hours => ${hoursAgo}))
  `;
}

const suppress = () => getAdminSql()`
  INSERT INTO awcms_whatsapp_suppressions
    (tenant_id, recipient_hash, recipient_masked, reason)
  VALUES (${TENANT_A}, ${hashes.primary}, '+62********890', 'stop_reply')
`;

const erase = () =>
  inTenant(TENANT_A, (tx) =>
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

function workerTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    await reassertRuntimeRoleLogins();

    if (!workerRoleActivated) {
      throw new Error("awcms_worker cannot log in: nothing here can run.");
    }

    await fn();
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("whatsapp_delivery: a reply with one file (#2342)", () => {
  let a1: MetaNumber;
  let logged: LogEntry[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
    resetWhatsappTemplatesForTests();
  }, 60_000);

  afterEach(() => setLogSink(null));

  beforeEach(async () => {
    await resetDatabase();
    registerTemplates();
    logged = [];
    setLogSink((entry) => logged.push(entry));
    resetProviderCircuitBreakersForTests();
    resetDatabaseCircuitBreakerForTests();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'wa2342-a', 'wa2342-a')
    `;
    a1 = await seedNumber(TENANT_A, "1110000000001", "2220000000001");
    await openWindow(a1);
  }, 60_000);

  async function queueOne(
    over: Parameters<typeof enqueue>[0] = {}
  ): Promise<string> {
    const queued = await enqueue({ senderAccountId: a1.id, ...over });

    expect(queued).toMatchObject({ status: "queued" });

    return messageId(queued);
  }

  /** Every place the reference, the name or the hash could stay behind. */
  async function expectNothingLeft(id: string): Promise<void> {
    expect(await row(id)).toMatchObject({
      attachment_reference: null,
      attachment_name: null,
      attachment_sha256: null,
      attachment_source: "it_file.store"
    });

    const elsewhere = (await getAdminSql()`
      SELECT coalesce(string_agg(t, ' '), '') AS text FROM (
        SELECT to_jsonb(e)::text AS t FROM awcms_domain_events e
        UNION ALL
        SELECT to_jsonb(a)::text FROM awcms_whatsapp_delivery_attempts a
        UNION ALL
        SELECT to_jsonb(m)::text FROM awcms_whatsapp_messages m
      ) s
    `) as { text: string }[];

    for (const value of [REFERENCE, FILE_NAME, PDF_ATTACHMENT.sha256]) {
      expect(elsewhere[0]!.text).not.toContain(value);
      expect(JSON.stringify(logged)).not.toContain(value);
    }
  }

  describe("one message with the file", () => {
    workerTest("a PDF arrives once, with its name and the text", async () => {
      const id = await queueOne();
      const meta = fakeMeta();
      const source = fakeSource();

      await run(meta, source);
      await run(meta, source, 60);

      expect(source.asked).toEqual([
        {
          tenantId: TENANT_A,
          reference: REFERENCE,
          maxBytes: PDF.byteLength
        }
      ]);
      expect(meta.uploads).toHaveLength(1);
      expect(meta.uploads[0]!.url).toEndWith("/1110000000001/media");
      expect(meta.uploads[0]!.contentType).toStartWith("multipart/form-data;");
      expect(meta.uploads[0]!.text).toContain("%PDF-1.7");
      // The name goes to the person, not to Meta's file store.
      expect(meta.uploads[0]!.text).not.toContain(FILE_NAME);
      expect(meta.messages).toEqual([
        {
          messaging_product: "whatsapp",
          to: "6281234567890",
          type: "document",
          document: {
            id: "900000001",
            filename: FILE_NAME,
            caption: "Here is the quotation."
          },
          biz_opaque_callback_data: id
        }
      ]);
      expect(meta.deleted).toEqual([]);
      expect(await row(id)).toMatchObject({
        status: "sent",
        provider_message_id: "wamid.T1"
      });
      await expectNothingLeft(id);
    });

    workerTest("a picture without a text has neither field", async () => {
      await queueOne({
        variables: { text: "" },
        attachment: {
          ...PDF_ATTACHMENT,
          mimeType: "image/jpeg",
          sizeBytes: JPEG.byteLength,
          sha256: sha256(JPEG),
          displayName: "room.jpg"
        }
      });

      const meta = fakeMeta();

      await run(
        meta,
        fakeSource(async () => JPEG)
      );

      expect(meta.messages[0]).toMatchObject({ type: "image" });
      expect(meta.messages[0]!.image).toEqual({ id: "900000001" });
    });

    workerTest("the text phase never touches it", async () => {
      const id = await queueOne();
      const text = await queueOne({
        templateKey: "it_file.text",
        attachment: undefined
      });
      const meta = fakeMeta();

      await dispatchWhatsappQueue(
        getWorkerRoleSql(),
        TENANT_A,
        dispatchOptions(meta)
      );

      expect(meta.messages).toHaveLength(1);
      expect(await row(text)).toMatchObject({ status: "sent" });
      expect(await row(id)).toMatchObject({ status: "queued" });

      await run(meta);

      expect(meta.messages).toHaveLength(2);
      expect(await row(id)).toMatchObject({ status: "sent" });
    });
  });

  describe("refused when it is queued", () => {
    const cases: [string, Parameters<typeof enqueue>[0], string][] = [
      ["no file", { attachment: undefined }, "ATTACHMENT_INVALID"],
      [
        "a file with a text template",
        { templateKey: "it_file.text" },
        "ATTACHMENT_INVALID"
      ],
      [
        "a file that was not scanned",
        {
          attachment: {
            ...PDF_ATTACHMENT,
            scannedClean: false
          } as unknown as Attachment
        },
        "ATTACHMENT_INVALID"
      ],
      [
        "an unknown source",
        { attachment: { ...PDF_ATTACHMENT, source: "it_other.store" } },
        "ATTACHMENT_INVALID"
      ],
      [
        "a text over the caption limit",
        { variables: { text: "x".repeat(1025) } },
        "TEXT_TOO_LONG"
      ]
    ];

    test.each(cases)("%s", async (_what, over, reason) => {
      expect(await enqueue({ senderAccountId: a1.id, ...over })).toEqual({
        status: "refused",
        reason
      } as never);
    });

    test("the deployment sender, and a deployment that has not switched it on", async () => {
      expect(await enqueue()).toEqual({
        status: "refused",
        reason: "ATTACHMENT_NOT_SUPPORTED"
      });
      expect(
        await enqueue(
          { senderAccountId: a1.id },
          { ...ENV, WHATSAPP_ATTACHMENTS_ENABLED: undefined }
        )
      ).toEqual({ status: "refused", reason: "ATTACHMENT_NOT_SUPPORTED" });
    });

    test("a tenant's own sender that is not a Meta number", async () => {
      // The answer of a StarSender device; only the provider matters here.
      const other: typeof senders = {
        ...senders,
        resolveWhatsappSender: async (tx, request) => {
          const answer = await senders.resolveWhatsappSender(tx, request);

          return answer.usable
            ? {
                ...answer,
                sender: { ...answer.sender, provider: "starsender" }
              }
            : answer;
        }
      };

      expect(
        await enqueue(
          { senderAccountId: a1.id },
          { ...ENV, WHATSAPP_STARSENDER_ENABLED: "true" },
          other
        )
      ).toEqual({
        status: "refused",
        reason: "ATTACHMENT_NOT_SUPPORTED"
      });
    });

    test("a closed window and somebody who asked to stop", async () => {
      await openWindow(a1, 25);
      expect(await enqueue({ senderAccountId: a1.id })).toEqual({
        status: "refused",
        reason: "OUTSIDE_SERVICE_WINDOW"
      });
      await openWindow(a1);
      await suppress();
      expect(await enqueue({ senderAccountId: a1.id })).toMatchObject({
        status: "suppressed"
      });
    });
  });

  describe("no longer allowed: the file is not even read", () => {
    const changes: [string, () => Promise<unknown>, string, string][] = [
      [
        "the window closed",
        () => openWindow(a1, 25),
        "failed",
        "outside_service_window"
      ],
      ["the person asked to stop", suppress, "cancelled", "consent_withdrawn"],
      ["the person was erased", erase, "cancelled", "recipient_erased"],
      [
        "the message was cancelled",
        () =>
          inTenant(TENANT_A, (tx) =>
            cancelWhatsappByCorrelation(tx, TENANT_A, "c-1")
          ),
        "cancelled",
        "cancelled"
      ]
    ];

    for (const [name, change, status, code] of changes) {
      workerTest(name, async () => {
        const id = await queueOne({ correlationId: "c-1" });

        await change();

        const meta = fakeMeta();
        const source = fakeSource();

        await run(meta, source);

        expect(source.asked).toEqual([]);
        expect(meta.uploads).toEqual([]);
        expect(meta.messages).toEqual([]);
        expect(await row(id)).toMatchObject({ status, failure_code: code });
        await expectNothingLeft(id);
      });

      workerTest(`${name}, during the upload`, async () => {
        const id = await queueOne({ correlationId: "c-1" });
        const cancelIsTooLate = code === "cancelled";
        const meta = fakeMeta({
          upload: async () => {
            await change();

            return json(200, { id: "777" });
          }
        });

        await run(meta);

        expect(meta.uploads).toHaveLength(1);

        if (cancelIsTooLate) {
          // As for a text: a message that is being sent is not cancelled.
          expect(meta.messages).toHaveLength(1);

          return;
        }

        expect(meta.messages).toEqual([]);
        // The file is taken back from Meta, where it would stay for 30 days.
        expect(meta.deleted).toEqual(["777"]);
        expect(await row(id)).toMatchObject({ status, failure_code: code });
        await expectNothingLeft(id);
      });
    }
  });

  describe("failures", () => {
    workerTest(
      "an upload that failed is repeated, and one message is sent",
      async () => {
        const id = await queueOne();
        const meta = fakeMeta({
          upload: (n) => (n === 1 ? LOST : json(200, { id: "778" }))
        });

        await run(meta);

        expect(meta.messages).toEqual([]);
        expect(await row(id)).toMatchObject({
          status: "retry_wait",
          send_started_at: null,
          attachment_reference: REFERENCE
        });

        await run(meta, fakeSource(), 60);
        await run(meta, fakeSource(), 600);

        expect(meta.uploads).toHaveLength(2);
        expect(meta.messages).toHaveLength(1);
        expect(await row(id)).toMatchObject({ status: "sent" });
      }
    );

    workerTest(
      "the connection is lost after the message left: not sent again",
      async () => {
        const id = await queueOne();
        const meta = fakeMeta({ message: () => LOST });

        await run(meta);
        await run(meta, fakeSource(), 60);

        expect(meta.uploads).toHaveLength(1);
        expect(meta.messages).toHaveLength(1);
        // The person may be about to open it.
        expect(meta.deleted).toEqual([]);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "outcome_unknown"
        });
        await expectNothingLeft(id);
      }
    );

    workerTest(
      "another pass took the message during the upload: this one sends nothing",
      async () => {
        const id = await queueOne();
        const meta = fakeMeta({
          upload: async () => {
            await getAdminSql()`
              UPDATE awcms_whatsapp_messages
              SET next_attempt_at = now() + interval '10 minutes'
              WHERE id = ${id}
            `;

            return json(200, { id: "779" });
          }
        });

        await run(meta);

        expect(meta.uploads).toHaveLength(1);
        expect(meta.messages).toEqual([]);
        expect(meta.deleted).toEqual(["779"]);
        expect(await row(id)).toMatchObject({
          status: "sending",
          send_started_at: null
        });
      }
    );

    for (const [name, status, deleted] of [
      ["refuses the message: the file is deleted there", 400, ["900000001"]],
      ["fails while it sends: the file stays, it may have arrived", 500, []]
    ] as [string, number, string[]][]) {
      workerTest(`Meta ${name}`, async () => {
        const id = await queueOne();
        const meta = fakeMeta({ message: () => json(status, {}) });

        await run(meta);

        expect(meta.messages).toHaveLength(1);
        expect(meta.deleted).toEqual(deleted);
        expect(await row(id)).toMatchObject({ status: "failed" });
        await expectNothingLeft(id);
      });
    }

    workerTest("a provider that takes no files: it ends", async () => {
      const id = await queueOne();
      const meta = fakeMeta();
      const source = fakeSource();
      const { buildSenderProvider } = dispatchOptions(meta);

      await run(meta, source, 0, {
        buildSenderProvider: (input) => {
          const built = buildSenderProvider(input);

          delete built?.uploadMedia;

          return built;
        }
      });

      expect(source.asked).toEqual([]);
      expect(meta.messages).toEqual([]);
      expect(await row(id)).toMatchObject({
        status: "failed",
        failure_code: "attachment_unsupported"
      });
      await expectNothingLeft(id);
    });

    for (const [name, change] of [
      ["takes no file any more", { attachment: undefined }],
      [
        "became a Meta template",
        {
          attachment: undefined,
          multilineVariables: undefined,
          providerTemplate: { name: "reply", language: "en" }
        }
      ]
    ] as [string, Partial<WhatsappTemplateDefinition>][]) {
      workerTest(
        `the template ${name} while the message waited: nothing is sent`,
        async () => {
          const id = await queueOne();

          registerTemplates({ ...REPLY_TEMPLATE, ...change });

          const meta = fakeMeta();
          const source = fakeSource();

          await run(meta, source);

          expect(source.asked).toEqual([]);
          expect(meta.messages).toEqual([]);
          expect(await row(id)).toMatchObject({
            status: "failed",
            failure_code: "attachment_unsupported"
          });
          await expectNothingLeft(id);
        }
      );
    }

    workerTest(
      "it expires after a day, unless the caller says otherwise",
      async () => {
        const id = await queueOne();
        const later = await queueOne({
          expiresAt: new Date(Date.now() + 48 * 3_600_000)
        });
        const source = fakeSource();
        const meta = fakeMeta();

        await run(meta, source, 24 * 60 + 5);

        expect(await row(id)).toMatchObject({ status: "expired" });
        await expectNothingLeft(id);
        // Not expired: its window is closed by then.
        expect(await row(later)).toMatchObject({
          status: "failed",
          failure_code: "outside_service_window"
        });
      }
    );

    workerTest(
      "Meta refuses the file: it ends, without Meta's words",
      async () => {
        const id = await queueOne();
        const meta = fakeMeta({
          upload: () =>
            json(400, { error: { code: 131053, message: `Bad ${FILE_NAME}` } })
        });

        await run(meta);

        expect(meta.messages).toEqual([]);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "attachment_rejected"
        });
        await expectNothingLeft(id);
      }
    );

    const contents: [string, Uint8Array, Partial<typeof PDF_ATTACHMENT>][] = [
      ["another size", new TextEncoder().encode("%PDF-1.7 x"), {}],
      [
        "another content of the same size",
        PDF.map((b, i) => (i === 10 ? b ^ 1 : b)),
        {}
      ],
      [
        "content of another type",
        JPEG,
        { sizeBytes: JPEG.byteLength, sha256: sha256(JPEG) }
      ]
    ];

    for (const [name, content, over] of contents) {
      workerTest(`${name}: not uploaded`, async () => {
        const id = await queueOne({
          attachment: { ...PDF_ATTACHMENT, ...over }
        });
        const meta = fakeMeta();

        await run(
          meta,
          fakeSource(async () => content)
        );

        expect(meta.uploads).toEqual([]);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "attachment_mismatch"
        });
        await expectNothingLeft(id);
      });
    }

    workerTest(
      "a source that fails for one tenant is still asked for another (#2395)",
      async () => {
        const tenantB = "b2395000-0000-4000-8000-00000000000b";

        await getAdminSql()`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantB}, 'wa2395-b', 'wa2395-b')
        `;
        const b1 = await seedNumber(tenantB, "1110000000002", "2220000000002");
        await openWindow(b1, 1, tenantB);
        const forA = await queueOne();
        const forB = messageId(
          await enqueue({ tenantId: tenantB, senderAccountId: b1.id })
        );
        const source = fakeSource(async ({ tenantId }) => {
          if (tenantId === TENANT_A) throw new Error("the store is down");

          return PDF;
        });
        // The run starts at a random tenant: pin it to the failing one.
        const random = spyOn(Math, "random").mockReturnValue(0);

        try {
          await dispatchWhatsappAttachments(
            getWorkerRoleSql(),
            [TENANT_A, tenantB],
            {
              ...dispatchOptions(fakeMeta()),
              attachmentSources: source.declared
            }
          );
        } finally {
          random.mockRestore();
        }

        expect(source.asked.map((call) => call.tenantId)).toEqual([
          TENANT_A,
          tenantB
        ]);
        expect((await row(forB)).status).toBe("sent");
        expect((await row(forA)).status).toBe("retry_wait");
      }
    );

    workerTest(
      "a source that hangs is asked once in the whole run, and a healthy one still serves (#2395)",
      async () => {
        const tenantB = "b2395000-0000-4000-8000-00000000000b";

        await getAdminSql()`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantB}, 'wa2395-b', 'wa2395-b')
        `;
        const b1 = await seedNumber(tenantB, "1110000000002", "2220000000002");
        await openWindow(b1, 1, tenantB);
        const forA = await queueOne();
        const ofB = async () =>
          messageId(
            await enqueue({ tenantId: tenantB, senderAccountId: b1.id })
          );
        const hungForB = await ofB();
        const healthyForB = await ofB();

        await getAdminSql()`
          UPDATE awcms_whatsapp_messages
          SET attachment_source = 'it_file.other'
          WHERE id = ${healthyForB}
        `;

        const hung = fakeSource(() => new Promise<null>(() => {}));
        const healthy = fakeSource();
        const random = spyOn(Math, "random").mockReturnValue(0);

        try {
          await dispatchWhatsappAttachments(
            getWorkerRoleSql(),
            [TENANT_A, tenantB],
            {
              ...dispatchOptions(fakeMeta()),
              fetchTimeoutMs: 50,
              attachmentSources: [
                ...hung.declared,
                {
                  moduleKey: "it_file",
                  source: {
                    ...healthy.declared[0]!.source,
                    key: "it_file.other"
                  }
                }
              ]
            }
          );
        } finally {
          random.mockRestore();
        }

        expect(hung.asked.map((call) => call.tenantId)).toEqual([TENANT_A]);
        expect(healthy.asked.map((call) => call.tenantId)).toEqual([tenantB]);
        expect((await row(healthyForB)).status).toBe("sent");
        expect((await row(hungForB)).status).toBe("queued");
        expect((await row(forA)).status).toBe("retry_wait");
      }
    );

    workerTest("an upload that keeps failing ends the message", async () => {
      const id = await queueOne();
      const meta = fakeMeta({ upload: () => json(503, {}) });

      for (const minutes of [0, 10, 60, 180, 360]) {
        resetProviderCircuitBreakersForTests();
        await run(meta, fakeSource(), minutes);
      }

      expect(meta.uploads).toHaveLength(4);
      expect(meta.messages).toEqual([]);
      expect(await row(id)).toMatchObject({
        status: "failed",
        failure_code: "provider_error"
      });
      await expectNothingLeft(id);
    });

    workerTest("a worker that died during the upload: sent once", async () => {
      const id = await queueOne();

      await getAdminSql()`
        UPDATE awcms_whatsapp_messages
        SET status = 'sending', next_attempt_at = now() - interval '1 minute'
        WHERE id = ${id}
      `;

      const meta = fakeMeta();

      await run(meta);

      expect(meta.messages).toHaveLength(1);
      expect(await row(id)).toMatchObject({ status: "sent" });
    });

    workerTest(
      "Meta's rate limit pauses this number for the rest of the run",
      async () => {
        await queueOne();
        await queueOne();

        const meta = fakeMeta({ upload: () => json(429, {}) });

        await run(meta);

        expect(meta.uploads).toHaveLength(1);
      }
    );

    workerTest(
      "the module of the source is switched off: it ends",
      async () => {
        const id = await queueOne();
        const source = fakeSource();

        await getAdminSql()`
        INSERT INTO awcms_modules (module_key, module_name)
        VALUES ('it_file', 'it_file')
        ON CONFLICT DO NOTHING
      `;
        await getAdminSql()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${TENANT_A}, 'it_file', false)
      `;
        await run(fakeMeta(), source);

        expect(source.asked).toEqual([]);
        expect(await row(id)).toMatchObject({
          status: "failed",
          failure_code: "attachment_unavailable"
        });
      }
    );

    workerTest("the file is gone, or nobody declares it: it ends", async () => {
      const gone = await queueOne();

      await run(
        fakeMeta(),
        fakeSource(async () => null)
      );
      expect(await row(gone)).toMatchObject({
        status: "failed",
        failure_code: "attachment_unavailable"
      });

      const undeclared = await queueOne();

      await run(fakeMeta(), { asked: [], declared: [] });
      expect(await row(undeclared)).toMatchObject({
        status: "failed",
        failure_code: "attachment_unavailable"
      });
    });

    for (const [name, fetch] of [
      [
        "throws",
        async () => {
          throw new Error(`cannot read ${REFERENCE}`);
        }
      ],
      ["never answers", () => new Promise<null>(() => {})]
    ] as [string, ModuleWhatsappAttachmentSource["fetch"]][]) {
      workerTest(
        `a source that ${name} is asked once per run, and the message waits`,
        async () => {
          const first = await queueOne();
          const second = await queueOne();
          const meta = fakeMeta();
          const source = fakeSource(fetch);

          await run(meta, source, 0, { fetchTimeoutMs: 50 });

          expect(source.asked).toHaveLength(1);
          expect(meta.uploads).toEqual([]);

          const states = [await row(first), await row(second)].map(
            (r) => r.status
          );

          expect(states.sort()).toEqual(["queued", "retry_wait"]);
          expect(JSON.stringify(await row(first))).not.toContain("cannot read");
          expect(JSON.stringify(logged)).not.toContain(REFERENCE);

          await run(meta, fakeSource(), 60);

          expect(meta.messages).toHaveLength(2);
        }
      );
    }

    workerTest("the time of a run ends: the rest waits", async () => {
      const id = await queueOne();
      const source = fakeSource();

      await run(fakeMeta(), source, 0, { runBudgetMs: 0 });

      expect(source.asked).toEqual([]);
      expect(await row(id)).toMatchObject({
        status: "queued",
        retry_count: 0
      });
    });
  });

  describe("the source reads as the tenant only", () => {
    workerTest(
      "its transaction is the tenant's, and ends with the fetch",
      async () => {
        await queueOne();

        let seen: unknown;

        await run(
          fakeMeta(),
          fakeSource(async ({ runInTenant }) => {
            seen = await runInTenant(
              async (tx) =>
                (
                  (await tx`
                    SELECT current_setting('app.current_tenant_id') AS tenant,
                           current_user::text AS role,
                           current_setting('statement_timeout') AS timeout
                  `) as Record<string, unknown>[]
                )[0]
            );

            return PDF;
          })
        );

        expect(seen).toEqual({
          tenant: TENANT_A,
          role: "awcms_worker",
          timeout: "10s"
        });
      }
    );
  });

  describe("the database keeps the rules", () => {
    test("a row with half an attachment, or one that may be repeated, is refused", async () => {
      const id = await queueOne();
      const admin = getAdminSql();

      for (const change of [
        admin`UPDATE awcms_whatsapp_messages SET attachment_reference = NULL WHERE id = ${id}`,
        admin`UPDATE awcms_whatsapp_messages SET attachment_name = NULL WHERE id = ${id}`,
        admin`UPDATE awcms_whatsapp_messages SET attachment_source = NULL WHERE id = ${id}`,
        admin`UPDATE awcms_whatsapp_messages SET attachment_mime_type = 'text/html' WHERE id = ${id}`,
        admin`UPDATE awcms_whatsapp_messages SET attachment_size_bytes = 16777217 WHERE id = ${id}`,
        admin`UPDATE awcms_whatsapp_messages SET delivery_policy = 'at_least_once' WHERE id = ${id}`
      ]) {
        await assertRejected(change, "a change to the attachment");
      }
    });

    workerTest("the dispatcher cannot change the attachment", async () => {
      const id = await queueOne();

      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          TENANT_A,
          (tx) => tx`
            UPDATE awcms_whatsapp_messages SET attachment_reference = 'other'
            WHERE id = ${id}
          `
        ),
        "the worker's change to the attachment"
      );
    });
  });
});
