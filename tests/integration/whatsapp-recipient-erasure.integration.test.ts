/**
 * One WhatsApp recipient can be erased while the ban on writing to them stays
 * (Issue #2341, ADR-0133 addendum of 2026-12-26).
 *
 * Everything runs the real code against PostgreSQL: the enqueue and the erasure
 * as `awcms_app`, the dispatcher as `awcms_worker`, and the data-subject
 * erasure through its own executor. "The number is gone" is checked by reading
 * every row of every table, not only the tables this module knows about.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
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
import { listModules } from "../../src/modules";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  findSubjectErasureBlock,
  findSubjectErasureHold,
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { resolveSubject } from "../../src/modules/data-lifecycle/application/subject-request-service";
import {
  buildSubjectPlan,
  erasureTargets
} from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  descriptorsForScope,
  type SubjectRequestScopeKey
} from "../../src/modules/data-lifecycle/domain/subject-request-scope";
import {
  createSuppression,
  grantMarketingConsent,
  withdrawMarketingConsent
} from "../../src/modules/whatsapp-delivery/application/whatsapp-consent-directory";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import {
  enqueueWhatsappMessage,
  whatsappDeliveryPortAdapter
} from "../../src/modules/whatsapp-delivery/application/whatsapp-enqueue";
import { purgeWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-queue-purge";
import type {
  WhatsappProvider,
  WhatsappSendRequest,
  WhatsappSendResult
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-provider-contract";
import {
  buildRecipientHashes,
  parseRecipientHashKeys
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import { registerWhatsappTemplate } from "../../src/modules/whatsapp-delivery/domain/whatsapp-templates";

const TENANT_A = "a2341000-0000-4000-8000-00000000000a";
const TENANT_B = "a2341000-0000-4000-8000-00000000000b";
const PHONE = "+6281234567890";
const OTHER_PHONE = "+6289876543210";
const MASK_TAIL = "7890";
/** The part of the number that every way of writing it has in common. */
const NUMBER = "81234567890";
/** A Meta message id is base64 of a few bytes and the recipient's digits. */
const META_ID = `wamid.${Buffer.concat([
  Buffer.from([0x1c, 0x18, 0x0d]),
  Buffer.from(PHONE.slice(1)),
  Buffer.from([0x15, 0x02, 0x00])
]).toString("base64")}`;

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 3) % 251)
  ).toString("base64");
const ENV = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_PROVIDER: "log",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${bytes(7)}`,
  WHATSAPP_RATE_PER_RECIPIENT_PER_HOUR: "1000",
  WHATSAPP_RATE_PER_TENANT_PER_HOUR: "100000"
} as unknown as NodeJS.ProcessEnv;
/** The same deployment after a key rotation: a new key writes, the old one is still read. */
const ROTATED_ENV = {
  ...ENV,
  WHATSAPP_RECIPIENT_HASH_KEYS: `k2:${bytes(11)},k1:${bytes(7)}`
} as unknown as NodeJS.ProcessEnv;

for (const [name, extra] of [
  ["plain", {}],
  ["once", { deliveryPolicy: "at_most_once" }],
  ["cleared", { clearContentAtEnd: true }]
] as const) {
  registerWhatsappTemplate({
    key: `erasure.${name}`,
    version: 1,
    purpose: "transactional",
    body: "Reminder for {{name}}",
    variables: ["name"],
    ...extra
  });
}
registerWhatsappTemplate({
  key: "erasure.promo",
  version: 1,
  purpose: "marketing",
  body: "Sale for {{name}}",
  variables: ["name"]
});

const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

let sequence = 0;

async function enqueue(
  over: Partial<Parameters<typeof enqueueWhatsappMessage>[1]> = {},
  tenantId = TENANT_A,
  env = ENV
) {
  return inTenant(tenantId, (tx) =>
    enqueueWhatsappMessage(
      tx,
      {
        tenantId,
        templateKey: "erasure.plain",
        variables: { name: "Sari" },
        recipient: { kind: "address", phone: PHONE },
        idempotencyKey: `erasure-${(sequence += 1)}`,
        ...over
      },
      { env }
    )
  );
}

async function queued(
  over: Parameters<typeof enqueue>[0] = {},
  tenantId = TENANT_A,
  env = ENV
): Promise<string> {
  const result = await enqueue(over, tenantId, env);

  if (result.status !== "queued") throw new Error(JSON.stringify(result));

  return result.messageId;
}

function fakeProvider(
  answer: (
    request: WhatsappSendRequest
  ) => WhatsappSendResult | Promise<WhatsappSendResult>
): WhatsappProvider & { requests: WhatsappSendRequest[] } {
  const requests: WhatsappSendRequest[] = [];

  return {
    requests,
    async send(request) {
      requests.push(request);

      return answer(request);
    },
    async healthCheck() {
      return { ok: true };
    }
  };
}

const ACCEPTED: WhatsappSendResult = { ok: true, providerMessageId: META_ID };
const REFUSED: WhatsappSendResult = {
  ok: false,
  error: "refused",
  retryable: false,
  failureCode: "rejected"
};

function dispatch(provider: WhatsappProvider, env = ENV) {
  return dispatchWhatsappQueue(getWorkerRoleSql(), TENANT_A, {
    resolveProvider: () => provider,
    now: new Date(Date.now() + 1000),
    env
  });
}

type Row = Record<string, unknown>;

async function rows(table: string, tenantId = TENANT_A): Promise<Row[]> {
  return (await getAdminSql().unsafe(
    `SELECT * FROM ${table} WHERE tenant_id = $1::uuid ORDER BY created_at`,
    [tenantId]
  )) as Row[];
}

async function message(id: string): Promise<Row> {
  return (
    (await getAdminSql()`
      SELECT * FROM awcms_whatsapp_messages WHERE id = ${id}
    `) as Row[]
  )[0]!;
}

/**
 * Every table of the schema with a row, in any column, that contains one of the
 * texts. The ledger of executed erasures (Issue #2404) keeps the keyed hashes
 * on purpose, so it is left out for a hash and for nothing else.
 */
async function tablesHolding(...texts: string[]): Promise<string[]> {
  const admin = getAdminSql();
  const tables = (await admin`
    SELECT c.relname AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname
  `) as { name: string }[];
  const found: string[] = [];

  for (const { name } of tables) {
    for (const text of texts) {
      if (name === "awcms_executed_erasures" && /:[0-9a-f]{64}$/.test(text)) {
        continue;
      }

      const hit = (await admin.unsafe(
        `SELECT 1 FROM "${name}" t WHERE position($1 in t::text) > 0 LIMIT 1`,
        [text]
      )) as unknown[];

      if (hit.length > 0) {
        found.push(name);
        break;
      }
    }
  }

  return found;
}

function hashesOf(tenantId: string, phone: string, env = ENV): string[] {
  const ring = parseRecipientHashKeys(env);

  if (!ring.ok) throw new Error("recipient ring");

  return buildRecipientHashes(tenantId, phone, ring).all;
}

function erase(phone = PHONE, tenantId = TENANT_A) {
  return inTenant(tenantId, (tx) =>
    whatsappDeliveryPortAdapter.eraseRecipient(tx, {
      tenantId,
      phone,
      legalHoldGuard: legalHoldGuardPortAdapter
    })
  );
}

async function seedPerson(
  label: string,
  phones: readonly { type: "phone" | "whatsapp"; value: string }[] = [],
  tenantId = TENANT_A
): Promise<{ profileId: string; tenantUserId: string }> {
  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${label}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile!.id}, ${`${label}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  for (const { type, value } of phones) {
    await admin`
      INSERT INTO awcms_profile_identifiers
        (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
         masked_value)
      VALUES (${tenantId}, ${profile!.id}, ${type}, ${value},
              ${`hash-${label}-${type}-${value.slice(-3)}`}, 'm')
    `;
  }

  return { profileId: profile!.id, tenantUserId: user!.id };
}

async function planFor(
  tx: Bun.SQL,
  tenantUserId: string,
  scope: SubjectRequestScopeKey = "full"
) {
  const resolution = await resolveSubject(tx, TENANT_A, tenantUserId);

  if (!resolution.resolved) throw new Error("subject did not resolve");

  return buildSubjectPlan(
    descriptorsForScope(collectSubjectDataDescriptors(listModules()), scope),
    resolution.subject
  );
}

/** What an approved request runs, in one transaction, as the approval route does. */
function eraseSubject(tenantUserId: string, scope?: SubjectRequestScopeKey) {
  return inTenant(TENANT_A, async (tx) => {
    const plan = await planFor(tx, tenantUserId, scope);
    const tables = erasureTargets(plan).map((entry) => entry.tableName);

    return runSubjectErasure(
      tx,
      TENANT_A,
      plan,
      await loadColumnTypes(tx, tables),
      await loadUniqueColumns(tx, tables),
      { revokedByTenantUserId: "00000000-0000-4000-8000-00000000a99e" }
    );
  });
}

async function grantAndWithdraw(tx: Bun.SQL, actor: string): Promise<void> {
  const granted = await grantMarketingConsent(tx, TENANT_A, actor, {
    phone: PHONE,
    source: "admin"
  });

  if (granted.outcome !== "granted") throw new Error(granted.outcome);

  await withdrawMarketingConsent(tx, TENANT_A, actor, granted.entry.id);
}

const HOLD = {
  scopeDescription: "Preserve data for an ongoing legal matter.",
  reason: "Litigation hold opened 2026-12 - do not purge.",
  authorityReference: "Court order 2026-12-CV-001",
  endsAt: null
};

async function hold(descriptorKey: string | null, actor: string) {
  const created = await inTenant(TENANT_A, (tx) =>
    createLegalHold(tx, TENANT_A, actor, { ...HOLD, descriptorKey })
  );

  if (!created.ok) throw new Error(JSON.stringify(created));

  return created.hold.id;
}

function workerTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => {
    await reassertRuntimeRoleLogins();

    if (!workerRoleActivated) {
      throw new Error("awcms_worker cannot log in: nothing would be proven.");
    }

    await fn();
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("whatsapp_delivery: erase one recipient, keep the ban (#2341)", () => {
  const saved = {
    ring: process.env.WHATSAPP_RECIPIENT_HASH_KEYS,
    country: process.env.WHATSAPP_DEFAULT_COUNTRY_CODE
  };

  beforeAll(async () => {
    // The consent functions, the port and the erasure read the ring from the
    // process environment, as the routes do.
    process.env.WHATSAPP_RECIPIENT_HASH_KEYS = ENV.WHATSAPP_RECIPIENT_HASH_KEYS;
    process.env.WHATSAPP_DEFAULT_COUNTRY_CODE = "62";
    await setupIntegrationDatabase();
  }, 60_000);

  afterAll(async () => {
    for (const [name, value] of [
      ["WHATSAPP_RECIPIENT_HASH_KEYS", saved.ring],
      ["WHATSAPP_DEFAULT_COUNTRY_CODE", saved.country]
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await teardownIntegrationDatabase();
  }, 60_000);

  beforeEach(async () => {
    process.env.WHATSAPP_RECIPIENT_HASH_KEYS = ENV.WHATSAPP_RECIPIENT_HASH_KEYS;
    await resetDatabase();
    resetDatabaseCircuitBreakerForTests();
    resetProviderCircuitBreakersForTests();
    for (const [id, code] of [
      [TENANT_A, "wa2341-a"],
      [TENANT_B, "wa2341-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  describe("by number", () => {
    workerTest(
      "finished and waiting messages are emptied, the waiting ones cancelled, and the number is in no table",
      async () => {
        const sent = await queued();
        await dispatch(fakeProvider(() => ACCEPTED));
        const failed = await queued();
        await dispatch(fakeProvider(() => REFUSED));
        // The adapters already mask digits; a text that slipped through counts too.
        await getAdminSql()`
          UPDATE awcms_whatsapp_messages SET last_error = ${`no route to ${PHONE}`}
          WHERE id = ${failed}
        `;
        await getAdminSql()`
          UPDATE awcms_whatsapp_delivery_attempts
          SET error_message = ${`no route to ${PHONE}`},
              provider_response_snippet = ${NUMBER}
          WHERE message_id = ${failed}
        `;
        const waiting = await queued();
        const retrying = await queued();
        await getAdminSql()`
          UPDATE awcms_whatsapp_messages SET status = 'retry_wait'
          WHERE id = ${retrying}
        `;
        const before = await message(sent);

        expect(await tablesHolding(NUMBER, META_ID)).toEqual([
          "awcms_whatsapp_delivery_attempts",
          "awcms_whatsapp_messages"
        ]);

        expect(await erase()).toEqual({
          outcome: "erased",
          messages: 4,
          cancelled: 2,
          outcomeUnknown: 0,
          attempts: 2,
          consents: 0,
          suppressions: 0,
          serviceWindows: 0,
          mediaRequests: 0
        });

        expect(
          await tablesHolding(NUMBER, META_ID, ...hashesOf(TENANT_A, PHONE))
        ).toEqual([]);
        // Listed for a repeat after a restore, under every key of the ring.
        expect(
          await getAdminSql()`
            SELECT DISTINCT recipient_hashes FROM awcms_executed_erasures
            WHERE kind = 'whatsapp_recipient' AND tenant_id = ${TENANT_A}
          `
        ).toEqual([
          { recipient_hashes: hashesOf(TENANT_A, PHONE).join(",") }
        ] as never);

        for (const id of [sent, failed, waiting, retrying]) {
          expect(await message(id)).toMatchObject({
            recipient: "[erased]",
            recipient_hash: "[erased]",
            recipient_masked: "[erased]",
            body: "[erased]",
            last_error: null,
            provider_message_id: null
          });
          // Not in `toMatchObject`: there `{}` matches any object.
          expect((await message(id)).variables).toEqual({});
        }

        // What was delivered, when and with which template stays countable, and
        // the retention clock of a finished message does not start again.
        const after = await message(sent);
        expect(after).toMatchObject({
          status: "sent",
          template_key: "erasure.plain"
        });
        // Not in `toMatchObject`: there any two dates are equal.
        expect([after.sent_at, after.updated_at]).toEqual([
          before.sent_at,
          before.updated_at
        ]);
        expect(await message(failed)).toMatchObject({
          status: "failed",
          failure_code: "rejected"
        });
        for (const id of [waiting, retrying]) {
          expect(await message(id)).toMatchObject({
            status: "cancelled",
            failure_code: "recipient_erased",
            next_attempt_at: null
          });
        }

        const provider = fakeProvider(() => ACCEPTED);
        expect(await dispatch(provider)).toMatchObject({ claimed: 0 });
        expect(provider.requests).toEqual([]);
      }
    );

    test("the erasure leaves one audit row with counts and nothing about the person", async () => {
      await queued();
      await erase();

      const audit = (await rows("awcms_audit_events")).filter(
        (row) => row.action === "recipient_erased"
      );

      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        module_key: "whatsapp_delivery",
        severity: "critical"
      });
      expect(JSON.stringify(audit[0])).toContain('"cancelled":1');
      expect(JSON.stringify(audit[0])).not.toContain(MASK_TAIL);
    });

    test("a suppression that a failed send writes while the erasure waits for its message is masked too", async () => {
      const id = await queued();
      const [hash] = hashesOf(TENANT_A, PHONE);
      let erasure: Promise<unknown> | undefined;

      await getAdminSql().begin(async (tx) => {
        await tx`SELECT id FROM awcms_whatsapp_messages WHERE id = ${id} FOR UPDATE`;
        const [{ pid }] = (await tx`SELECT pg_backend_pid() AS pid`) as [
          { pid: number }
        ];

        erasure = erase();

        for (let waited = false; !waited;) {
          await Bun.sleep(20);
          const [row] = (await getAdminSql()`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${pid} = ANY(pg_blocking_pids(pid))
          `) as { n: number }[];

          waited = row!.n > 0;
        }

        await tx`
          INSERT INTO awcms_whatsapp_suppressions
            (tenant_id, recipient_hash, recipient_masked, reason)
          VALUES (${TENANT_A}, ${hash!}, ${`+*********${MASK_TAIL}`},
                  'hard_failure')
        `;
      });
      await erasure;

      expect(await rows("awcms_whatsapp_suppressions")).toEqual([
        expect.objectContaining({
          recipient_hash: hash,
          recipient_masked: "[erased]"
        })
      ]);
    });

    test("a suppressed number stays refused, and the row that refuses it no longer shows the number", async () => {
      await inTenant(TENANT_A, (tx) =>
        createSuppression(tx, TENANT_A, null, {
          phone: PHONE,
          reason: "manual"
        })
      );
      const refused = { status: "suppressed", reason: "opt_out" } as const;
      expect(await enqueue()).toEqual(refused);

      await erase();

      expect(await enqueue()).toEqual(refused);

      const [row] = await rows("awcms_whatsapp_suppressions");
      expect(row).toMatchObject({
        recipient_hash: hashesOf(TENANT_A, PHONE)[0],
        recipient_masked: "[erased]"
      });
    });

    test("somebody who withdrew their consent stays refused, also after a key rotation", async () => {
      const operator = await seedPerson("operator");
      await inTenant(TENANT_A, async (tx) => {
        await grantAndWithdraw(tx, operator.tenantUserId);
      });
      process.env.WHATSAPP_RECIPIENT_HASH_KEYS =
        ROTATED_ENV.WHATSAPP_RECIPIENT_HASH_KEYS;
      expect(await erase()).toMatchObject({ outcome: "erased", consents: 1 });

      expect(
        await enqueue({ templateKey: "erasure.promo" }, TENANT_A, ROTATED_ENV)
      ).toEqual({ status: "suppressed", reason: "opt_out" });
      expect(
        await inTenant(TENANT_A, (tx) =>
          grantMarketingConsent(tx, TENANT_A, operator.tenantUserId, {
            phone: PHONE,
            source: "admin"
          })
        )
      ).toMatchObject({ outcome: "withdrawn_requires_reinstatement" });
      expect((await rows("awcms_whatsapp_consents"))[0]).toMatchObject({
        status: "withdrawn",
        recipient_masked: "[erased]"
      });
    });

    test("a consent that was still valid is kept for the count but no longer leads to the number", async () => {
      const operator = await seedPerson("operator");
      await inTenant(TENANT_A, async (tx) => {
        await grantAndWithdraw(tx, operator.tenantUserId);
        // The reinstatement keeps the operator's own words, which may name the person.
        await grantMarketingConsent(tx, TENANT_A, operator.tenantUserId, {
          phone: PHONE,
          source: "admin",
          reinstateWithdrawn: true,
          evidenceRef: `called ${PHONE}`
        });
      });
      expect(await tablesHolding(NUMBER)).toEqual(["awcms_whatsapp_consents"]);

      await erase();

      expect(await tablesHolding(NUMBER, ...hashesOf(TENANT_A, PHONE))).toEqual(
        []
      );
      const [consent] = await rows("awcms_whatsapp_consents");
      expect(consent).toMatchObject({
        status: "granted",
        recipient_masked: "[erased]"
      });
      expect(String(consent!.recipient_hash)).toStartWith("[erased]:");
      expect(await enqueue({ templateKey: "erasure.promo" })).toEqual({
        status: "refused",
        reason: "CONSENT_REQUIRED"
      });
    });

    test("the reply window of the number closes and no longer leads to it", async () => {
      const [account] = (await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${TENANT_A}, 'whatsapp_cloud', 'waba_phone_number', '5551',
                'n', 'api_token', 'connected') RETURNING id
      `) as { id: string }[];
      for (const phone of [PHONE, OTHER_PHONE]) {
        await getAdminSql()`
          INSERT INTO awcms_whatsapp_service_windows
            (tenant_id, sender_account_id, recipient_hash, last_inbound_at)
          VALUES (${TENANT_A}, ${account!.id},
                  ${hashesOf(TENANT_A, phone)[0]!}, now())
        `;
      }

      expect(await erase()).toMatchObject({ serviceWindows: 1 });

      const open = (await getAdminSql()`
        SELECT recipient_hash FROM awcms_whatsapp_service_windows
        WHERE last_inbound_at > now() - interval '24 hours'
      `) as { recipient_hash: string }[];
      expect(open.map((row) => row.recipient_hash)).toEqual([
        hashesOf(TENANT_A, OTHER_PHONE)[0]!
      ]);
      expect(await tablesHolding(...hashesOf(TENANT_A, PHONE))).toEqual([]);
    });

    test("another number and another tenant are untouched", async () => {
      const other = await queued({
        recipient: { kind: "address", phone: OTHER_PHONE }
      });
      const foreign = await queued({}, TENANT_B);
      await queued();
      const kept = [await message(other), await message(foreign)];

      await erase();

      expect([await message(other), await message(foreign)]).toEqual(kept);
    });

    test("a second run changes nothing, an unusable number is refused", async () => {
      await queued();
      await erase();
      const after = await rows("awcms_whatsapp_messages");

      expect(await erase()).toMatchObject({ outcome: "erased", messages: 0 });
      expect(await rows("awcms_whatsapp_messages")).toEqual(after);
      expect(await erase("not a number")).toEqual({ outcome: "invalid_phone" });
    });

    test("without a usable key ring nothing is written, because a ban could not be found", async () => {
      const id = await queued();
      const before = await message(id);
      delete process.env.WHATSAPP_RECIPIENT_HASH_KEYS;

      expect(await erase()).toEqual({ outcome: "misconfigured" });
      expect(await message(id)).toEqual(before);
    });

    test("under a legal hold nothing is written; after its release the same call works", async () => {
      const operator = await seedPerson("operator");
      const id = await queued();
      const before = await message(id);

      for (const key of [
        "whatsapp_delivery.messages",
        "whatsapp_delivery.delivery_attempts",
        null
      ]) {
        const holdId = await hold(key, operator.tenantUserId);
        expect(await erase()).toEqual({ outcome: "held" });
        expect(await message(id)).toEqual(before);
        await inTenant(TENANT_A, (tx) =>
          releaseLegalHold(tx, TENANT_A, operator.tenantUserId, holdId, {
            releaseReason: "The matter is closed and the data may go."
          })
        );
      }

      expect(await erase()).toMatchObject({ outcome: "erased", messages: 1 });
    });
  });

  describe("while the dispatcher is sending", () => {
    for (const [name, answer] of [
      ["accepted", ACCEPTED],
      [
        "failed for good",
        { ...REFUSED, error: `cannot reach ${PHONE}` } as WhatsappSendResult
      ],
      [
        "failed, to be repeated",
        {
          ok: false,
          error: `cannot reach ${PHONE}`,
          retryable: true,
          failureCode: "provider_error"
        } as WhatsappSendResult
      ],
      [
        "refused as a number without WhatsApp",
        {
          ok: false,
          error: `cannot reach ${PHONE}`,
          retryable: false,
          recipientInvalid: true,
          failureCode: "recipient_invalid"
        } as WhatsappSendResult
      ]
    ] as const) {
      workerTest(
        `a send that is ${name} after the erasure writes nothing about the person`,
        async () => {
          const id = await queued();
          await dispatch(
            fakeProvider(async () => {
              expect(await erase()).toMatchObject({ outcomeUnknown: 1 });

              return answer;
            })
          );

          expect(await message(id)).toMatchObject({
            status: "failed",
            failure_code: "outcome_unknown",
            recipient: "[erased]",
            provider_message_id: null,
            last_error: null
          });
          expect(
            await tablesHolding(NUMBER, META_ID, ...hashesOf(TENANT_A, PHONE))
          ).toEqual([]);
          expect(await rows("awcms_whatsapp_delivery_attempts")).toEqual([]);

          const events = (await getAdminSql()`
            SELECT event_type, payload FROM awcms_domain_events
            WHERE tenant_id = ${TENANT_A} ORDER BY event_sequence
          `) as { event_type: string; payload: Row }[];
          expect(events.map((event) => event.event_type)).toEqual([
            "awcms.whatsapp.message.queued",
            "awcms.whatsapp.message.failed"
          ]);
          expect(JSON.stringify(events[1]!.payload)).toContain("[erased]");
          expect(JSON.stringify(events[1]!.payload)).not.toContain(MASK_TAIL);
        }
      );
    }

    test("a claimed message whose call had not begun is cancelled, not called uncertain", async () => {
      const id = await queued({ templateKey: "erasure.once" });
      await getAdminSql()`
        UPDATE awcms_whatsapp_messages
        SET status = 'sending', next_attempt_at = now() + interval '5 minutes'
        WHERE id = ${id}
      `;

      expect(await erase()).toMatchObject({ cancelled: 1, outcomeUnknown: 0 });
      expect(await message(id)).toMatchObject({
        status: "cancelled",
        failure_code: "recipient_erased"
      });
    });
  });

  describe("through an approved data-subject erasure", () => {
    test("the person's messages and the profile-less ones of their numbers go; those of another profile stay", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const colleague = await seedPerson("colleague", [
        { type: "phone", value: PHONE }
      ]);
      const own = await queued({
        recipient: { kind: "profile", profileId: person.profileId }
      });
      const guest = await queued();
      const shared = await queued({
        recipient: { kind: "profile", profileId: colleague.profileId }
      });
      const kept = await message(shared);

      const result = await eraseSubject(person.tenantUserId);

      for (const id of [own, guest]) {
        expect(await message(id)).toMatchObject({
          status: "cancelled",
          failure_code: "recipient_erased",
          recipient: "[erased]",
          body: "[erased]"
        });
      }
      expect(await message(shared)).toEqual(kept);
      expect(result.skippedColumns).toEqual([]);
      expect(
        result.outcomes.find(
          (outcome) => outcome.key === "whatsapp_delivery.whatsapp_messages"
        )
      ).toMatchObject({ rowsAffected: 2 });
    });

    test("a number nobody else has is unlinked everywhere, the ban stays, and every written table is reported", async () => {
      const person = await seedPerson("person", [
        // A national form, as a person types it.
        { type: "phone", value: "0812-3456-7890" }
      ]);
      await queued();
      await inTenant(TENANT_A, async (tx) => {
        await grantMarketingConsent(tx, TENANT_A, person.tenantUserId, {
          phone: PHONE,
          source: "admin"
        });
        await createSuppression(tx, TENANT_A, person.tenantUserId, {
          phone: PHONE,
          reason: "stop_reply"
        });
      });

      const result = await eraseSubject(person.tenantUserId);

      expect(await tablesHolding(NUMBER, "3456-7890")).toEqual([]);
      expect(await tablesHolding(...hashesOf(TENANT_A, PHONE))).toEqual([
        "awcms_whatsapp_suppressions"
      ]);
      expect(await enqueue()).toMatchObject({ status: "suppressed" });
      const written = Object.fromEntries(
        result.outcomes.map((o) => [o.key, o.rowsAffected])
      );
      expect(written).toMatchObject({
        "whatsapp_delivery.whatsapp_messages": 1,
        "whatsapp_delivery.whatsapp_consents": 1,
        "whatsapp_delivery.whatsapp_suppressions": 1,
        "whatsapp_delivery.whatsapp_delivery_attempts": 0,
        "whatsapp_delivery.whatsapp_service_windows": 0
      });
    });

    test("the consent of a number that another profile also has stays theirs", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      await seedPerson("colleague", [{ type: "phone", value: PHONE }]);
      await inTenant(TENANT_A, (tx) =>
        grantMarketingConsent(tx, TENANT_A, person.tenantUserId, {
          phone: PHONE,
          source: "admin"
        })
      );
      const kept = (await rows("awcms_whatsapp_consents"))[0]!;

      await eraseSubject(person.tenantUserId);

      expect((await rows("awcms_whatsapp_consents"))[0]).toMatchObject({
        recipient_hash: kept.recipient_hash,
        recipient_masked: kept.recipient_masked
      });
    });

    test("a legal hold blocks the request before it writes, and only for a person with WhatsApp data", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const quiet = await seedPerson("quiet", [
        { type: "whatsapp", value: OTHER_PHONE }
      ]);
      await queued();
      await hold("whatsapp_delivery.messages", quiet.tenantUserId);

      const block = (tenantUserId: string, scope?: SubjectRequestScopeKey) =>
        inTenant(TENANT_A, async (tx) =>
          findSubjectErasureBlock(tx, await planFor(tx, tenantUserId, scope))
        );

      expect(await block(person.tenantUserId)).toBe(
        "whatsapp_delivery.legal_hold"
      );
      expect(await block(quiet.tenantUserId)).toBeNull();
      expect(await block(person.tenantUserId, "account_class")).toBeNull();
      // A caller that did not ask first is stopped too, with nothing written.
      const before = await rows("awcms_profile_identifiers");
      const error = await assertRejected(
        eraseSubject(person.tenantUserId),
        "an erasure under a legal hold"
      );
      expect(String(error)).toContain("whatsapp_delivery.legal_hold");
      expect(await rows("awcms_profile_identifiers")).toEqual(before);
    });

    test("a hold on the consent register blocks and is named", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const actor = person.tenantUserId;
      await inTenant(TENANT_A, (tx) =>
        grantMarketingConsent(tx, TENANT_A, actor, {
          phone: PHONE,
          source: "admin"
        })
      );
      await hold("whatsapp_delivery.consents", actor);

      const answer = await inTenant(TENANT_A, async (tx) => {
        const plan = await planFor(tx, actor);

        return {
          block: await findSubjectErasureBlock(tx, plan),
          hold: await findSubjectErasureHold(tx, TENANT_A, plan)
        };
      });

      expect(answer).toEqual({
        block: "whatsapp_delivery.legal_hold",
        hold: {
          descriptorKeys: ["whatsapp_delivery.consents"],
          tenantWide: false
        }
      });
    });

    test("a hold on everything also protects a person with only a consent or a suppression", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const actor = person.tenantUserId;
      const block = () =>
        inTenant(TENANT_A, async (tx) =>
          findSubjectErasureBlock(tx, await planFor(tx, actor))
        );

      await hold(null, actor);
      expect(await block()).toBeNull();

      await inTenant(TENANT_A, (tx) =>
        createSuppression(tx, TENANT_A, actor, {
          phone: PHONE,
          reason: "manual"
        })
      );
      expect(await block()).toBe("whatsapp_delivery.legal_hold");

      await getAdminSql()`DELETE FROM awcms_whatsapp_suppressions`;
      expect(await block()).toBeNull();

      await inTenant(TENANT_A, (tx) =>
        grantMarketingConsent(tx, TENANT_A, actor, {
          phone: PHONE,
          source: "admin"
        })
      );
      expect(await block()).toBe("whatsapp_delivery.legal_hold");
    });

    test("without a key ring the approval still erases the messages and names what it could not reach", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const id = await queued();
      await inTenant(TENANT_A, (tx) =>
        createSuppression(tx, TENANT_A, person.tenantUserId, {
          phone: OTHER_PHONE,
          reason: "manual"
        })
      );
      delete process.env.WHATSAPP_RECIPIENT_HASH_KEYS;

      const result = await eraseSubject(person.tenantUserId);

      expect(await message(id)).toMatchObject({ recipient: "[erased]" });
      expect(result.skippedColumns).toEqual([
        "whatsapp_delivery.recipient_hash_keys_unavailable"
      ]);
    });

    test("without a key ring and without anything stored under a key, nothing is reported as missed", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      delete process.env.WHATSAPP_RECIPIENT_HASH_KEYS;

      expect((await eraseSubject(person.tenantUserId)).skippedColumns).toEqual(
        []
      );
    });

    test("a retention proposal of the account class leaves WhatsApp alone", async () => {
      const person = await seedPerson("person", [
        { type: "whatsapp", value: PHONE }
      ]);
      const id = await queued({
        recipient: { kind: "profile", profileId: person.profileId }
      });
      const before = await message(id);

      await eraseSubject(person.tenantUserId, "account_class");

      expect(await message(id)).toEqual(before);
    });
  });

  describe("a template that empties its content at the end", () => {
    const templateKey = "erasure.cleared";
    const expectEmpty = async (id: string) => {
      const { body, variables } = await message(id);

      expect({ body, variables }).toEqual({ body: "", variables: {} });
    };

    workerTest("sent", async () => {
      const id = await queued({ templateKey });
      expect(await message(id)).toMatchObject({ body: "Reminder for Sari" });
      await dispatch(fakeProvider(() => ACCEPTED));

      expect(await message(id)).toMatchObject({ status: "sent" });
      await expectEmpty(id);
    });

    workerTest("failed, with no provider text kept", async () => {
      const id = await queued({ templateKey });
      await dispatch(
        fakeProvider(() => ({ ...REFUSED, error: "refused: Reminder for S" }))
      );

      expect(await message(id)).toMatchObject({
        status: "failed",
        last_error: "Provider reported rejected."
      });
      await expectEmpty(id);
      expect((await rows("awcms_whatsapp_delivery_attempts"))[0]).toMatchObject(
        {
          provider_response_snippet: null,
          error_message: "Provider reported rejected."
        }
      );
    });

    test("cancelled by its caller", async () => {
      const id = await queued({ templateKey, correlationId: "booking-1" });
      await inTenant(TENANT_A, (tx) =>
        whatsappDeliveryPortAdapter.cancelByCorrelation(
          tx,
          TENANT_A,
          "booking-1"
        )
      );

      expect(await message(id)).toMatchObject({
        status: "cancelled"
      });
      await expectEmpty(id);
    });

    test("cancelled by a suppression", async () => {
      const id = await queued({ templateKey });
      await inTenant(TENANT_A, (tx) =>
        createSuppression(tx, TENANT_A, null, {
          phone: PHONE,
          reason: "manual"
        })
      );

      expect(await message(id)).toMatchObject({
        status: "cancelled"
      });
      await expectEmpty(id);
    });

    workerTest("expired", async () => {
      const id = await queued({
        templateKey,
        expiresAt: new Date(Date.now() + 60_000)
      });
      await purgeWhatsappQueue(
        getWorkerRoleSql(),
        TENANT_A,
        legalHoldGuardPortAdapter,
        { now: new Date(Date.now() + 120_000) }
      );

      expect(await message(id)).toMatchObject({ status: "expired" });
      await expectEmpty(id);
    });

    workerTest(
      "the dispatcher role may not empty another message, nor choose this",
      async () => {
        const id = await queued();
        const asWorker = (sets: string) =>
          withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
            tx.unsafe(
              `UPDATE awcms_whatsapp_messages SET ${sets} WHERE id = $1::uuid`,
              [id]
            )
          );

        const cleared = await assertRejected(
          asWorker("body = ''"),
          "emptying a plain message"
        );
        expect((cleared as { errno?: string }).errno).toBe("23514");
        const chosen = await assertRejected(
          asWorker("clear_content_at_end = true"),
          "choosing to empty the content"
        );
        expect((chosen as { errno?: string }).errno).toBe("42501");
      }
    );
  });
});
