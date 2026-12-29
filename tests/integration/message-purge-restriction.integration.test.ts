/**
 * The purge of Telegram, push and WhatsApp rows waits while the processing of
 * that person's data is restricted (Issue #2463 step 2, ADR-0203), against a
 * real PostgreSQL, on the role the jobs run as in production (`awcms_worker`)
 * and with two tenants.
 *
 * MUTATION PROOFS each test is written against (not run locally; CI only):
 *
 * - Drop the clause of any DELETE -> "stays, and goes afterwards" goes RED for
 *   that table.
 * - Move a clause after the LIMIT -> "takes no place in a batch" goes RED.
 * - Drop `requested` from the status list -> the request tests go RED.
 * - Ask in a separate step that reads a failure as "nobody" -> "nothing is
 *   deleted when the question cannot be answered" goes RED.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { purgePushQueue } from "../../src/modules/push-delivery/application/push-queue-purge";
import { purgeTelegramQueue } from "../../src/modules/telegram-delivery/application/telegram-queue-purge";
import { purgeWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-queue-purge";

const T1 = "b2463000-0000-4000-8000-00000000000a";
const T2 = "b2463000-0000-4000-8000-00000000000b";

/** Past every retention period of the three queues. */
const OLD_DAYS = 400;

const TABLES = [
  "awcms_push_delivery_attempts",
  "awcms_push_messages",
  "awcms_push_subscriptions",
  "awcms_telegram_delivery_attempts",
  "awcms_telegram_messages",
  "awcms_telegram_bindings",
  "awcms_whatsapp_delivery_attempts",
  "awcms_whatsapp_messages"
] as const;

type Rows = Record<(typeof TABLES)[number], string>;

type Person = { userId: string; profileId: string };

let counter = 0;
const staff = new Map<string, string>();

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error("awcms_worker is not activated, so nothing was tested.");
  }

  return false;
}

async function person(tenant: string): Promise<Person> {
  counter += 1;

  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${`Person ${counter}`}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile!.id}, ${`m-${counter}@example.test`}, 'hash')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  return { userId: user!.id, profileId: profile!.id };
}

async function insertedId(rows: unknown): Promise<string> {
  return (rows as { id: string }[])[0]!.id;
}

/** One ended, old row in every table, all of them about `who`. */
async function oldRows(
  tenant: string,
  who: Person,
  days: number = OLD_DAYS
): Promise<Rows> {
  counter += 1;

  const admin = getAdminSql();
  const tag = `n-${counter}`;
  const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const subscription = await insertedId(
    await admin`
    INSERT INTO awcms_push_subscriptions
      (tenant_id, tenant_user_id, transport, endpoint, endpoint_hash,
       endpoint_masked, status, created_at, updated_at)
    VALUES (${tenant}, ${who.userId}, 'fcm', ${tag}, ${tag}, '***',
            'disabled', ${at}, ${at})
    RETURNING id
  `
  );
  const push = await insertedId(
    await admin`
    INSERT INTO awcms_push_messages
      (tenant_id, category, subscription_id, recipient_tenant_user_id, status,
       title, body, created_at, updated_at)
    VALUES (${tenant}, 'test.notice', ${subscription}, ${who.userId}, 'sent',
            'Title', 'Body', ${at}, ${at})
    RETURNING id
  `
  );
  const pushAttempt = await insertedId(
    await admin`
    INSERT INTO awcms_push_delivery_attempts
      (tenant_id, message_id, attempt_no, outcome, provider_name, created_at)
    VALUES (${tenant}, ${push}, 1, 'success', 'test', ${at})
    RETURNING id
  `
  );

  const binding = await insertedId(
    await admin`
    INSERT INTO awcms_telegram_bindings
      (tenant_id, principal_id, status, chat_hash, hash_key_id, chat_masked,
       revoked_at, revoke_cause, created_at, updated_at)
    VALUES (${tenant}, ${who.userId}, 'revoked', ${`k1:${tag}`}, 'k1', '***1',
            ${at}, 'self_admin', ${at}, ${at})
    RETURNING id
  `
  );
  const telegram = await insertedId(
    await admin`
    INSERT INTO awcms_telegram_messages
      (tenant_id, idempotency_key, template_key, principal_id, binding_id,
       body, status, expires_at, created_at, updated_at)
    VALUES (${tenant}, ${tag}, 'test.notice', ${who.userId}, ${binding},
            'Body', 'sent', ${at}, ${at}, ${at})
    RETURNING id
  `
  );
  const telegramAttempt = await insertedId(
    await admin`
    INSERT INTO awcms_telegram_delivery_attempts
      (tenant_id, message_id, attempt_no, outcome, provider_name, created_at)
    VALUES (${tenant}, ${telegram}, 1, 'success', 'test', ${at})
    RETURNING id
  `
  );

  const whatsapp = await insertedId(
    await admin`
    INSERT INTO awcms_whatsapp_messages
      (tenant_id, idempotency_key, template_key, purpose, recipient,
       recipient_hash, recipient_masked, profile_id, body, status,
       created_at, updated_at)
    VALUES (${tenant}, ${tag}, 'test.notice', 'transactional', '+10000000000',
            ${tag}, '***', ${who.profileId}, 'Body', 'sent', ${at}, ${at})
    RETURNING id
  `
  );
  const whatsappAttempt = await insertedId(
    await admin`
    INSERT INTO awcms_whatsapp_delivery_attempts
      (tenant_id, message_id, attempt_no, outcome, provider_name, created_at)
    VALUES (${tenant}, ${whatsapp}, 1, 'success', 'test', ${at})
    RETURNING id
  `
  );

  return {
    awcms_push_delivery_attempts: pushAttempt,
    awcms_push_messages: push,
    awcms_push_subscriptions: subscription,
    awcms_telegram_delivery_attempts: telegramAttempt,
    awcms_telegram_messages: telegram,
    awcms_telegram_bindings: binding,
    awcms_whatsapp_delivery_attempts: whatsappAttempt,
    awcms_whatsapp_messages: whatsapp
  };
}

/** The tables that still hold the row of `rows`. */
async function remaining(rows: Rows): Promise<string[]> {
  const found: string[] = [];

  for (const table of TABLES) {
    const hit = (await getAdminSql().unsafe(
      `SELECT 1 FROM ${table} WHERE id = $1`,
      [rows[table]]
    )) as unknown[];

    if (hit.length > 0) found.push(table);
  }

  return found;
}

async function restrict(tenant: string, profileId: string): Promise<string> {
  return insertedId(
    await getAdminSql()`
    INSERT INTO awcms_processing_restrictions
      (tenant_id, profile_id, received_at, request_note, recorded_by)
    VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.', ${staff.get(tenant)!})
    RETURNING id
  `
  );
}

async function apply(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
}

async function lift(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

async function refuse(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'refused', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The law forbids it.', refusal_ground = 'law_forbids'
    WHERE id = ${id}
  `;
}

async function purge(tenant: string, batchLimit?: number): Promise<void> {
  const sql = getWorkerRoleSql();
  const options = batchLimit === undefined ? {} : { batchLimit };

  await purgePushQueue(sql, tenant, legalHoldGuardPortAdapter, options);
  await purgeTelegramQueue(sql, tenant, legalHoldGuardPortAdapter, options);
  await purgeWhatsappQueue(sql, tenant, legalHoldGuardPortAdapter, options);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the message purges and a processing restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [T1, "msg2463-a"],
      [T2, "msg2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
      staff.set(id, (await person(id)).userId);
    }
  });

  test("rows of a restricted person stay, and go after the restriction ends", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const kept = await oldRows(T1, restricted);
    const others = await oldRows(T1, await person(T1));
    const elsewhere = await oldRows(T2, await person(T2));
    const request = await restrict(T1, restricted.profileId);

    // A request that waits for a decision already counts.
    await purge(T1);
    await purge(T2);

    expect(await remaining(kept)).toEqual([...TABLES]);
    expect(await remaining(others)).toEqual([]);
    expect(await remaining(elsewhere)).toEqual([]);

    await apply(request);
    await purge(T1);

    expect(await remaining(kept)).toEqual([...TABLES]);

    await lift(request);
    await purge(T1);

    expect(await remaining(kept)).toEqual([]);
  });

  test("a refused request holds nothing", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const rows = await oldRows(T1, who);

    await refuse(await restrict(T1, who.profileId));
    await purge(T1);

    expect(await remaining(rows)).toEqual([]);
  });

  test("a restricted person takes no place in a batch", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // The oldest rows of every table are the restricted person's.
    const kept = await oldRows(T1, restricted, OLD_DAYS + 10);
    const others = await oldRows(T1, await person(T1));

    await restrict(T1, restricted.profileId);
    await purge(T1, 1);

    expect(await remaining(kept)).toEqual([...TABLES]);
    expect(await remaining(others)).toEqual([]);
  });

  test("nothing is deleted when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const rows = await oldRows(T1, await person(T1));
    const sql = getWorkerRoleSql();
    const admin = getAdminSql();

    await admin.unsafe(
      "REVOKE SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions FROM awcms_worker"
    );

    try {
      for (const run of [
        purgePushQueue,
        purgeTelegramQueue,
        purgeWhatsappQueue
      ]) {
        await assertRejected(run(sql, T1, legalHoldGuardPortAdapter), run.name);
      }

      expect(await remaining(rows)).toEqual([...TABLES]);
    } finally {
      await admin.unsafe(
        "GRANT SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions TO awcms_worker"
      );
    }
  });
});
