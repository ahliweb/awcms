/**
 * The four queue dispatchers (email, push, whatsapp_delivery, telegram_delivery) claim at most
 * `limit` rows per tick, against a real PostgreSQL, as the least-privilege
 * `awcms_worker` role (Issue #1007).
 *
 * The regression: `UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP
 * LOCKED)` can claim MORE than `n` rows. When the statistics describe a
 * near-empty table, the planner picks a nested-loop semi join, re-runs the
 * locked `LIMIT` subquery once per outer row, and the second pass hands out a
 * row the same statement already claimed. A `WITH due AS MATERIALIZED (...)`
 * CTE computes the locked id set once and cannot be re-run.
 *
 * The seed reproduces the stale-statistics condition: ANALYZE the queue table
 * while it holds ONE due row, then insert four more due rows. A claim with
 * `limit: 1` must claim exactly one.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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

import {
  adminUrlForDatabase,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  appDatabaseUrl,
  setOutboundHold,
  grantOutboundHoldToOwner,
  ownerDatabaseUrl,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import type { EmailProvider } from "../../src/modules/email/domain/email-provider-contract";
import { dispatchPushQueue } from "../../src/modules/push-delivery/application/push-dispatch";
import type { PushProvider } from "../../src/modules/push-delivery/domain/push-provider-contract";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import type { WhatsappProvider } from "../../src/modules/whatsapp-delivery/domain/whatsapp-provider-contract";
import { dispatchTelegramQueue } from "../../src/modules/telegram-delivery/application/telegram-dispatch";
import type { TelegramProvider } from "../../src/modules/telegram-delivery/domain/telegram-provider-contract";

const TENANT = "10070000-0000-4000-8000-000000000001";
const DUE_ROWS = 5;
const LIMIT = 1;

const EMAIL_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "fake"
} as unknown as NodeJS.ProcessEnv;

const PUSH_ENV = {
  PUSH_ENABLED: "true",
  PUSH_PROVIDER: "log"
} as unknown as NodeJS.ProcessEnv;

// The dispatcher fails closed without a recipient hash key ring, so the claim
// is never reached without one.
const WHATSAPP_ENV = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_PROVIDER: "log",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv;

// The Telegram dispatcher fails closed without the chat-encryption ring, so the
// claim is never reached without one.
const TELEGRAM_ENV = {
  TELEGRAM_ENABLED: "true",
  TELEGRAM_CHAT_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv;

// The providers are stubs that accept every send. The assertions concern the
// CLAIM, so nothing here should reach a real transport.
const ACCEPTING_EMAIL = {
  send: async () => ({ ok: true })
} as unknown as EmailProvider;
const ACCEPTING_PUSH = {
  supportedTransports: ["web_push", "fcm"],
  send: async () => ({ ok: true })
} as unknown as PushProvider;
const ACCEPTING_WHATSAPP = {
  send: async () => ({ ok: true, providerMessageId: "wamid.1007" }),
  healthCheck: async () => ({ ok: true })
} as unknown as WhatsappProvider;

const ACCEPTING_TELEGRAM = {
  send: async () => ({ ok: true, providerMessageId: "9001" }),
  healthCheck: async () => ({ ok: true })
} as unknown as TelegramProvider;

const admin = () => getAdminSql();

async function seedTenant(): Promise<void> {
  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'q1007', 'q1007')
  `;
}

/** A push subscription needs the profile → identity → tenant-user chain. */
async function seedSubscription(): Promise<string> {
  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Queue Claim') RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'queue-claim@example.test', 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const subscription = (await admin()`
    INSERT INTO awcms_push_subscriptions
      (tenant_id, tenant_user_id, transport, endpoint, endpoint_hash,
       endpoint_masked)
    VALUES (${TENANT}, ${tenantUser[0]!.id}, 'fcm', 'fcm-token-1007',
            ${"h".repeat(64)}, 'fcm-***1007')
    RETURNING id
  `) as { id: string }[];

  return subscription[0]!.id;
}

async function seedEmail(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await admin()`
      INSERT INTO awcms_email_messages
        (tenant_id, category, to_address, to_address_hash, to_address_masked,
         subject, status)
      VALUES (${TENANT}, 'auth.password_reset', ${`user${i}@example.test`},
              ${"h".repeat(64)}, 'u***@example.test', 'Subject', 'queued')
    `;
  }
}

/**
 * A Telegram message needs the whole chain: a tenant user holding a role, a
 * binding, and the tenant's switch turned on (the dispatcher re-checks all
 * three before it claims anything). The chat ciphertext is never decrypted by
 * this test: it asserts the CLAIM only.
 */
async function seedTelegramBinding(): Promise<{
  principalId: string;
  bindingId: string;
}> {
  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Queue Claim Tg') RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'queue-claim-tg@example.test', 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const role = (await admin()`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'q1007-staff', 'Staff') RETURNING id
  `) as { id: string }[];

  await admin()`
    INSERT INTO awcms_access_policies
      (tenant_id, tenant_user_id, role_id, scope_type, scope_id, status,
       effective_from)
    VALUES (${TENANT}, ${tenantUser[0]!.id}, ${role[0]!.id}, 'tenant',
            ${TENANT}, 'active', now() - interval '1 minute')
  `;
  await admin()`
    INSERT INTO awcms_telegram_settings (tenant_id, enabled, updated_by)
    VALUES (${TENANT}, true, ${tenantUser[0]!.id})
  `;

  // A binding may only become `active` as the application role, from
  // `pending_confirmation` (sql/216): insert it pending, then activate it the
  // way the confirm route does.
  const binding = (await admin()`
    INSERT INTO awcms_telegram_bindings
      (tenant_id, principal_id, status, chat_ciphertext, chat_hash,
       hash_key_id, chat_masked, pending_expires_at)
    VALUES (${TENANT}, ${tenantUser[0]!.id}, 'pending_confirmation',
            'not-decrypted-here', ${`k1:${"0".repeat(64)}`}, 'k1', '***567',
            now() + interval '10 minutes')
    RETURNING id
  `) as { id: string }[];

  await withTenantOrThrow(
    getRuntimeSql(),
    TENANT,
    (tx) => tx`
      UPDATE awcms_telegram_bindings
      SET status = 'active', confirmed_at = now(), pending_expires_at = NULL
      WHERE id = ${binding[0]!.id}
    `
  );

  return { principalId: tenantUser[0]!.id, bindingId: binding[0]!.id };
}

async function seedTelegram(
  count: number,
  from: number,
  chain: { principalId: string; bindingId: string }
): Promise<void> {
  for (let i = from; i < from + count; i += 1) {
    await admin()`
      INSERT INTO awcms_telegram_messages
        (tenant_id, idempotency_key, template_key, principal_id, binding_id,
         body, status, expires_at)
      VALUES (${TENANT}, ${`k1007-tg-${i}`}, 'system.ops_alert',
              ${chain.principalId}, ${chain.bindingId}, 'Alert', 'queued',
              now() + interval '1 hour')
    `;
  }
}

async function seedPush(count: number, subscriptionId: string): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await admin()`
      INSERT INTO awcms_push_messages
        (tenant_id, category, subscription_id, recipient_tenant_user_id, title,
         body, status)
      SELECT ${TENANT}, 'account.notice', id, tenant_user_id, 'Title', 'Body',
             'queued'
      FROM awcms_push_subscriptions WHERE id = ${subscriptionId}
    `;
  }
}

async function seedWhatsapp(count: number, from: number): Promise<void> {
  for (let i = from; i < from + count; i += 1) {
    await admin()`
      INSERT INTO awcms_whatsapp_messages
        (tenant_id, idempotency_key, template_key, template_version, purpose,
         recipient, recipient_hash, recipient_masked, body, status)
      VALUES (${TENANT}, ${`k1007-${i}`}, 'it1007.reminder', 1, 'transactional',
              '+6281234567890', ${`k1:${"0".repeat(64)}`}, '+*********7890',
              'Reminder', 'queued')
    `;
  }
}

/**
 * The stale-statistics condition: the table is analyzed while it holds one
 * due row, then the rest of the due rows arrive. The planner's estimate of the
 * table stays at one row, which is what selects the nested-loop plan.
 */
async function analyzeThenFill(
  table: string,
  seedFirst: () => Promise<void>,
  seedRest: () => Promise<void>
): Promise<void> {
  await seedFirst();
  await admin().unsafe(`ANALYZE ${table}`);
  await seedRest();
}

async function countRows(table: string, status: string): Promise<number> {
  const rows = (await admin().unsafe(
    `SELECT count(*)::int AS n FROM ${table} WHERE status = $1`,
    [status]
  )) as { n: number }[];

  return rows[0]!.n;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("queue claim honours LIMIT against PostgreSQL (Issue #1007)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant();
  });

  test("email: LIMIT 1 claims exactly one of five due rows", async () => {
    if (!workerRoleActivated) return;

    await analyzeThenFill(
      "awcms_email_messages",
      () => seedEmail(1),
      () => seedEmail(DUE_ROWS - 1)
    );

    const result = await dispatchEmailQueue(getWorkerRoleSql(), TENANT, {
      limit: LIMIT,
      env: EMAIL_ENV,
      resolveProvider: () => ACCEPTING_EMAIL
    });

    expect(result.claimed).toBe(1);
    expect(await countRows("awcms_email_messages", "queued")).toBe(
      DUE_ROWS - 1
    );
  });

  test("push: LIMIT 1 claims exactly one of five due rows", async () => {
    if (!workerRoleActivated) return;

    const subscriptionId = await seedSubscription();
    await analyzeThenFill(
      "awcms_push_messages",
      () => seedPush(1, subscriptionId),
      () => seedPush(DUE_ROWS - 1, subscriptionId)
    );

    const result = await dispatchPushQueue(getWorkerRoleSql(), TENANT, {
      limit: LIMIT,
      env: PUSH_ENV,
      resolveProvider: () => ACCEPTING_PUSH
    });

    expect(result.claimed).toBe(1);
    expect(await countRows("awcms_push_messages", "queued")).toBe(DUE_ROWS - 1);
  });

  test("whatsapp_delivery: LIMIT 1 claims exactly one of five due rows", async () => {
    if (!workerRoleActivated) return;

    await analyzeThenFill(
      "awcms_whatsapp_messages",
      () => seedWhatsapp(1, 0),
      () => seedWhatsapp(DUE_ROWS - 1, 1)
    );

    const result = await dispatchWhatsappQueue(getWorkerRoleSql(), TENANT, {
      limit: LIMIT,
      env: WHATSAPP_ENV,
      resolveProvider: () => ACCEPTING_WHATSAPP
    });

    expect(result.claimed).toBe(1);
    expect(await countRows("awcms_whatsapp_messages", "queued")).toBe(
      DUE_ROWS - 1
    );
  });

  test("telegram_delivery: LIMIT 1 claims exactly one of five due rows", async () => {
    if (!workerRoleActivated) return;

    const chain = await seedTelegramBinding();
    await analyzeThenFill(
      "awcms_telegram_messages",
      () => seedTelegram(1, 0, chain),
      () => seedTelegram(DUE_ROWS - 1, 1, chain)
    );

    const result = await dispatchTelegramQueue(getWorkerRoleSql(), TENANT, {
      limit: LIMIT,
      env: TELEGRAM_ENV,
      resolveProvider: () => ACCEPTING_TELEGRAM
    });

    expect(result.claimed).toBe(1);
    expect(await countRows("awcms_telegram_messages", "queued")).toBe(
      DUE_ROWS - 1
    );
  });
});

suite("the outbound hold of a restored database (Issue #2437)", () => {
  const dispatchEmail = () =>
    dispatchEmailQueue(getWorkerRoleSql(), TENANT, {
      env: EMAIL_ENV,
      resolveProvider: () => ACCEPTING_EMAIL
    });

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant();
  });

  afterEach(async () => {
    await setOutboundHold(null);
  });

  /** One restored message and one queued after the hold began, per category. */
  async function seedMailAroundTheHold(): Promise<string> {
    const since = new Date(Date.now() - 60_000).toISOString();

    for (const [category, age] of [
      ["auth.password_reset", "1 hour"],
      ["auth.password_reset", "1 second"],
      ["system.announcement", "1 second"]
    ]) {
      await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, to_address, to_address_hash, to_address_masked,
           subject, status, created_at)
        VALUES (${TENANT}, ${category}, 'held@example.test', ${"h".repeat(64)},
                'h***@example.test', ${`${category} ${age}`}, 'queued',
                now() - ${age}::interval)
      `;
    }

    return since;
  }

  const queuedSubjects = async () =>
    (
      (await admin()`
        SELECT subject FROM awcms_email_messages
        WHERE status = 'queued' ORDER BY subject
      `) as { subject: string }[]
    ).map((row) => row.subject);

  test("email: only a password reset queued after the start leaves", async () => {
    if (!workerRoleActivated) return;

    const since = await seedMailAroundTheHold();

    // Until the replay has written its mark, not even a password reset leaves.
    await setOutboundHold(since);
    expect((await dispatchEmail()).claimed).toBe(0);

    await setOutboundHold(`${since};open=0`);
    expect((await dispatchEmail()).claimed).toBe(1);
    expect(await queuedSubjects()).toEqual([
      "auth.password_reset 1 hour",
      "system.announcement 1 second"
    ]);

    await setOutboundHold(null);

    expect((await dispatchEmail()).claimed).toBe(2);
  });

  test("email: a hold whose start cannot be read sends nothing", async () => {
    if (!workerRoleActivated) return;

    await seedMailAroundTheHold();
    await setOutboundHold("yes");

    expect((await dispatchEmail()).claimed).toBe(0);
    expect(await queuedSubjects()).toHaveLength(3);
  });

  test("push, whatsapp_delivery and telegram_delivery claim nothing", async () => {
    if (!workerRoleActivated) return;

    await seedPush(2, await seedSubscription());
    await seedWhatsapp(2, 0);
    await seedTelegram(2, 0, await seedTelegramBinding());
    await setOutboundHold(new Date().toISOString());

    const results = [
      await dispatchPushQueue(getWorkerRoleSql(), TENANT, {
        env: PUSH_ENV,
        resolveProvider: () => ACCEPTING_PUSH
      }),
      await dispatchWhatsappQueue(getWorkerRoleSql(), TENANT, {
        env: WHATSAPP_ENV,
        resolveProvider: () => ACCEPTING_WHATSAPP
      }),
      await dispatchTelegramQueue(getWorkerRoleSql(), TENANT, {
        env: TELEGRAM_ENV,
        resolveProvider: () => ACCEPTING_TELEGRAM
      })
    ];

    expect(results.map((result) => result.claimed)).toEqual([0, 0, 0]);

    for (const table of [
      "awcms_push_messages",
      "awcms_whatsapp_messages",
      "awcms_telegram_messages"
    ]) {
      expect(await countRows(table, "queued")).toBe(2);
    }
  });

  const releaseAs = (url: string, ...args: string[]) =>
    Bun.spawnSync(["bun", "scripts/outbound-release.ts", ...args], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        DATABASE_URL: url
      }
    });
  const release = (...args: string[]) =>
    releaseAs(adminUrlForDatabase(EPHEMERAL_DATABASE_NAME), ...args);

  const statuses = async () =>
    (
      (await admin()`
        SELECT status FROM awcms_push_messages ORDER BY status
      `) as { status: string }[]
    ).map((row) => row.status);

  const releaseAudit = async () =>
    (await admin()`
      SELECT actor_tenant_user_id, attributes FROM awcms_audit_events
      WHERE action = 'outbound.released'
    `) as {
      actor_tenant_user_id: string | null;
      attributes: Record<string, unknown>;
    }[];

  test("outbound:release changes nothing where it may not lift the hold", async () => {
    if (!workerRoleActivated) return;

    await seedPush(1, await seedSubscription());
    await setOutboundHold(
      `${new Date(Date.now() + 1000).toISOString()};open=0`
    );

    const refused = Bun.spawnSync(["bun", "scripts/outbound-release.ts"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        DATABASE_URL: appDatabaseUrl()
      }
    });

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("may not lift the hold");
    expect(await statuses()).toEqual(["queued"]);
  });

  test("outbound:release names the command for a start it cannot read", async () => {
    if (!workerRoleActivated) return;

    await setOutboundHold("yes");

    for (const args of [[], ["--without-replay", "--reason=drill"]]) {
      const refused = release(...args);

      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain(
        "SET awcms.outbound_hold = '"
      );
    }
  });

  test("outbound:release --without-replay needs a reason, warns and is audited", async () => {
    if (!workerRoleActivated) return;

    await seedPush(1, await seedSubscription());
    await setOutboundHold(new Date(Date.now() + 1000).toISOString());

    expect(release("--without-replay").exitCode).toBe(1);
    expect(release("--without-replay", "--reason= ").exitCode).toBe(1);
    expect(release("--reason=no flag").exitCode).toBe(1);
    expect(await statuses()).toEqual(["queued"]);

    const released = release("--without-replay", "--reason=the list is lost");

    expect(released.exitCode).toBe(0);
    expect(released.stderr.toString()).toContain("Erased");
    expect(await statuses()).toEqual(["cancelled"]);
    expect((await releaseAudit())[0]!.attributes).toMatchObject({
      withoutReplay: true,
      reason: "the list is lost"
    });
  });

  test("outbound:release records the actor, and refuses an unknown one first", async () => {
    if (!workerRoleActivated) return;

    await seedPush(1, await seedSubscription());
    await seedTelegramBinding();
    const [user] = (await admin()`
      SELECT id FROM awcms_tenant_users WHERE tenant_id = ${TENANT} LIMIT 1
    `) as { id: string }[];
    await setOutboundHold(
      `${new Date(Date.now() + 1000).toISOString()};open=0`
    );

    for (const actor of [
      `q1007:${crypto.randomUUID()}`,
      `nobody:${user!.id}`,
      "q1007"
    ]) {
      expect(release(`--actor=${actor}`).exitCode).toBe(1);
    }
    expect(await statuses()).toEqual(["queued"]);

    expect(release(`--actor=q1007:${user!.id}`).exitCode).toBe(0);
    expect((await releaseAudit())[0]!.actor_tenant_user_id).toBe(user!.id);
  });

  test("outbound:release as a database owner without superuser cancels what was restored", async () => {
    if (!workerRoleActivated) return;

    await seedPush(1, await seedSubscription());
    await seedWhatsapp(1, 0);
    await seedTelegram(1, 0, await seedTelegramBinding());
    await seedEmail(1);
    // A second later than the rows above: `created_at` is finer than `since`.
    const since = new Date(Date.now() + 1000).toISOString();
    await seedEmail(1);

    // Content that must not outlive a cancellation (the first message only).
    await admin()`
      UPDATE awcms_whatsapp_messages
      SET clear_content_at_end = true, body = 'code 1234',
          variables = '{"code": "1234"}'::jsonb
    `;

    // One more in each other queue, queued after the hold began.
    const chain = (await admin()`
      SELECT principal_id, binding_id FROM awcms_telegram_messages
    `) as { principal_id: string; binding_id: string }[];
    const subscription = (await admin()`
      SELECT id FROM awcms_push_subscriptions
    `) as { id: string }[];
    await seedPush(1, subscription[0]!.id);
    await seedWhatsapp(1, 1);
    await seedTelegram(1, 1, {
      principalId: chain[0]!.principal_id,
      bindingId: chain[0]!.binding_id
    });

    for (const table of [
      "awcms_email_messages",
      "awcms_push_messages",
      "awcms_whatsapp_messages",
      "awcms_telegram_messages"
    ]) {
      await admin().unsafe(
        `UPDATE ${table} SET created_at = now() + interval '1 minute'
         WHERE id = (SELECT id FROM ${table} ORDER BY created_at DESC, id LIMIT 1)`
      );
    }

    await setOutboundHold(since);
    expect(release().exitCode).toBe(1);

    await setOutboundHold(`${since};open=2`);
    expect(release().stderr.toString()).toContain("left 2 entries open");

    // Every tenant table has FORCE row security, which binds its owner too.
    await grantOutboundHoldToOwner(true);

    try {
      const released = releaseAs(ownerDatabaseUrl(), "--accept-open");

      expect(released.stderr.toString()).toBe("");
      expect(released.exitCode).toBe(0);
    } finally {
      await grantOutboundHoldToOwner(false);
    }

    for (const table of [
      "awcms_email_messages",
      "awcms_push_messages",
      "awcms_whatsapp_messages",
      "awcms_telegram_messages"
    ]) {
      expect(await countRows(table, "cancelled")).toBe(1);
      expect(await countRows(table, "queued")).toBe(1);
    }

    expect(
      (await admin()`
        SELECT body, variables FROM awcms_whatsapp_messages
        WHERE status = 'cancelled'
      `) as unknown[]
    ).toEqual([{ body: "", variables: {} }]);

    // Queued after the hold began: kept, and sent once the hold is gone.
    expect((await dispatchEmail()).claimed).toBe(1);
    expect(release().stdout.toString()).toContain("there is no outbound hold");
  });
});
