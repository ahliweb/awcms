/**
 * Issue #2437, ADR-0210 section 8: a Telegram opt-out or an ended staff chat
 * binding recorded after a backup is in force again once the backup is restored
 * and `erasures:replay` has run. A backup is taken, people stop, the list is
 * exported, the backup is restored into a copy and the command runs against that
 * copy as `awcms_app`. `sql/1901` is checked on the source.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseErasureList } from "../../src/lib/retention/erasure-list";
import { replayTelegramBindingEnd } from "../../src/modules/telegram-delivery/application/telegram-binding-replay";
import { replayTelegramConsentWithdrawal } from "../../src/modules/telegram-engagement/application/consent-withdrawal-replay";
import {
  appRoleUrlForDatabase,
  ensureHandlerDatabaseReady,
  integrationEnabled,
  resetHandlerDatabase,
  setupIntegrationDatabase,
  teardownHandlerDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";

const ROOT = path.join(import.meta.dir, "..", "..");
const LIVE = "telegram_stop_replay_2437";
const CIPHER = "v2:k1:aaaa:bbbb:cccc";
const fx = createCrmFixture("tg-stops-2437");
const { admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
const ids = {
  account: "",
  leaver: "",
  marketingOnly: "",
  stays: "",
  late: "",
  binding: "",
  pending: "",
  message: ""
};

const liveUrl = () =>
  Object.assign(new URL(process.env.DATABASE_URL!), {
    pathname: `/${LIVE}`
  }).toString();

const baseEnv = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  BACKUP_DIR: directory
});

function script(name: string) {
  const result = Bun.spawnSync(
    ["bash", path.join(ROOT, "deploy", "backup", name)],
    { env: { ...baseEnv(), DATABASE_URL: process.env.DATABASE_URL! } }
  );

  expect(result.stderr.toString()).not.toContain("ERROR");
  expect(result.exitCode).toBe(0);
}

const file = (pattern: RegExp) =>
  path.join(
    directory,
    readdirSync(directory)
      .filter((name) => pattern.test(name))
      .sort()
      .at(-1)!
  );

function replay(...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "erasure-replay.ts"),
      `--list=${file(/\.erasures\.jsonl$/)}`,
      `--backup=${file(/\.dump$/)}`,
      `--actor=tg-stops-2437:${world.owner.tenantUserId}`,
      ...args
    ],
    {
      cwd: ROOT,
      env: {
        ...baseEnv(),
        DATABASE_URL: appRoleUrlForDatabase(LIVE),
        ERASURE_REPLAY_OWNER_DATABASE_URL: liveUrl(),
        BACKUP_ALLOW_PLAINTEXT: "1"
      }
    }
  );

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString()
  };
}

async function seedAccount(tenantId: string): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode)
    VALUES (${tenantId}, 'telegram', 'bot', ${`bot-${tenantId}`},
            'Invented bot', 'bot_token')
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function consent(
  sql: Bun.SQL,
  tenantId: string,
  contactId: string,
  purpose: "support" | "transactional" | "marketing",
  action: "opt_in" | "opt_out"
): Promise<void> {
  const method =
    action === "opt_out"
      ? "stop_command"
      : purpose === "support"
        ? "start_command"
        : "consent_button";

  await sql`
    INSERT INTO awcms_telegram_engagement_consents
      (tenant_id, contact_id, purpose, action, method, notice_version,
       occurred_at)
    VALUES (${tenantId}, ${contactId}, ${purpose}, ${action}, ${method},
            ${method === "consent_button" ? "v1" : null}, now())
  `;
}

async function seedContact(
  tenantId: string,
  accountId: string,
  digit: string
): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_telegram_engagement_contacts
      (tenant_id, account_id, contact_hash, chat_ciphertext)
    VALUES (${tenantId}, ${accountId}, ${`k1:${digit.repeat(64)}`}, ${CIPHER})
    RETURNING id
  `) as { id: string }[];

  await consent(admin(), tenantId, row!.id, "support", "opt_in");
  await consent(admin(), tenantId, row!.id, "marketing", "opt_in");

  return row!.id;
}

async function seedBinding(principalId: string, digit: string) {
  const [row] = (await admin()`
    INSERT INTO awcms_telegram_bindings
      (tenant_id, principal_id, status, chat_ciphertext, chat_hash,
       hash_key_id, chat_masked, pending_expires_at)
    VALUES (${world.tenantId}, ${principalId}, 'pending_confirmation',
            ${CIPHER}, ${`k1:${digit.repeat(64)}`}, 'k1', 'tg-0000',
            now() + interval '1 day')
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function endBinding(id: string): Promise<void> {
  await admin()`
    UPDATE awcms_telegram_bindings
    SET status = 'revoked', chat_ciphertext = NULL, pending_expires_at = NULL,
        revoked_at = now(), revoke_cause = 'self_stop'
    WHERE id = ${id}
  `;
}

/** What the restored copy would still send. */
async function state(): Promise<Record<string, unknown>> {
  const purposes = async (contactId: string) => {
    const [contact] = (await live`
      SELECT state FROM awcms_telegram_engagement_contacts
      WHERE id = ${contactId}
    `) as { state: string }[];
    const rows = (await live`
      SELECT DISTINCT ON (purpose) purpose, action
      FROM awcms_telegram_engagement_consents
      WHERE contact_id = ${contactId}
      ORDER BY purpose, evidence_seq DESC
    `) as { purpose: string; action: string }[];

    return [
      contact!.state,
      ...rows.map((row) => `${row.purpose}:${row.action}`)
    ].join(" ");
  };
  const binding = async (id: string) => {
    const [row] = (await live`
      SELECT status, chat_ciphertext IS NULL AS erased
      FROM awcms_telegram_bindings WHERE id = ${id}
    `) as { status: string; erased: boolean }[];

    return `${row!.status}${row!.erased ? " erased" : ""}`;
  };
  const [message] = (await live`
    SELECT status FROM awcms_telegram_engagement_messages
    WHERE id = ${ids.message}
  `) as { status: string }[];

  return {
    leaver: await purposes(ids.leaver),
    marketingOnly: await purposes(ids.marketingOnly),
    stays: await purposes(ids.stays),
    binding: await binding(ids.binding),
    pending: await binding(ids.pending),
    message: message!.status
  };
}

const RESTORED = {
  leaver: "started marketing:opt_in support:opt_in",
  marketingOnly: "started marketing:opt_in support:opt_in transactional:opt_in",
  stays: "started marketing:opt_in support:opt_in",
  binding: "active",
  pending: "pending_confirmation",
  message: "queued"
};

const STOPPED = {
  ...RESTORED,
  leaver: "stopped marketing:opt_out support:opt_out",
  // Without a support withdrawal the contact stays `started`.
  marketingOnly:
    "started marketing:opt_out support:opt_in transactional:opt_out",
  binding: "revoked erased",
  pending: "revoked erased",
  message: "cancelled"
};

async function telegramEntries(tenantId: string): Promise<string[]> {
  const rows = (await admin()`
    SELECT kind || ' ' || target_id::text || ' ' || executed_at::text AS entry
    FROM awcms_executed_erasures
    WHERE tenant_id = ${tenantId} AND kind LIKE 'telegram%'
    ORDER BY 1
  `) as { entry: string }[];

  return rows.map((row) => row.entry);
}

suite("erasures:replay repeats Telegram opt-outs (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("tg-stops-2437");
    directory = mkdtempSync(path.join(tmpdir(), "tg-stops-"));

    ids.account = await seedAccount(world.tenantId);
    ids.leaver = await seedContact(world.tenantId, ids.account, "a");
    ids.marketingOnly = await seedContact(world.tenantId, ids.account, "b");
    ids.stays = await seedContact(world.tenantId, ids.account, "c");
    await consent(
      admin(),
      world.tenantId,
      ids.marketingOnly,
      "transactional",
      "opt_in"
    );
    const [message] = (await admin()`
      INSERT INTO awcms_telegram_engagement_messages
        (tenant_id, account_id, contact_id, purpose, kind,
         consent_evidence_id, text_ciphertext, status, next_attempt_at,
         expires_at)
      SELECT ${world.tenantId}::uuid, ${ids.account}::uuid,
             ${ids.marketingOnly}::uuid, 'marketing', 'text', id, ${CIPHER},
             'queued', now(), now() + interval '1 day'
      FROM awcms_telegram_engagement_consents
      WHERE contact_id = ${ids.marketingOnly} AND purpose = 'marketing'
      RETURNING id
    `) as { id: string }[];
    ids.message = message!.id;

    ids.binding = await seedBinding(world.owner.tenantUserId, "d");
    // Only the application role may activate a binding (sql/216).
    await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
      await tx.unsafe("SET LOCAL ROLE awcms_app");
      await tx`
        UPDATE awcms_telegram_bindings
        SET status = 'active', confirmed_at = now(), pending_expires_at = NULL
        WHERE id = ${ids.binding}
      `;
    });
    ids.pending = await seedBinding(world.owner.tenantUserId, "e");

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);

    await consent(admin(), world.tenantId, ids.leaver, "support", "opt_out");
    await consent(admin(), world.tenantId, ids.leaver, "marketing", "opt_out");
    await consent(
      admin(),
      world.tenantId,
      ids.marketingOnly,
      "marketing",
      "opt_out"
    );
    await consent(
      admin(),
      world.tenantId,
      ids.marketingOnly,
      "transactional",
      "opt_out"
    );
    await endBinding(ids.binding);
    await endBinding(ids.pending);
    // Someone who came after the backup: nothing to send to in the copy.
    ids.late = await seedContact(world.tenantId, ids.account, "f");
    await consent(admin(), world.tenantId, ids.late, "support", "opt_out");
    script("export-erasures.sh");

    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    await admin().unsafe(`CREATE DATABASE ${LIVE}`);
    const restored = Bun.spawnSync(
      ["pg_restore", `--dbname=${liveUrl()}`, file(/\.dump$/)],
      { env: baseEnv() }
    );

    expect(restored.stderr.toString()).not.toContain("error:");
    live = new Bun.SQL(liveUrl(), { max: 2 });
  }, 180_000);

  afterAll(async () => {
    await live?.end();
    if (directory) {
      await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
      rmSync(directory, { recursive: true, force: true });
    }
    restoreCrmEnv();
    await teardownIntegrationDatabase();
    await teardownHandlerDatabase();
  });

  test("the list names records, never a chat hash or ciphertext", () => {
    const text = readFileSync(file(/\.erasures\.jsonl$/), "utf8");
    const telegram = parseErasureList(text).entries.filter((entry) =>
      entry.kind.startsWith("telegram")
    );

    expect(telegram.length).toBe(7);
    expect(telegram.every((entry) => entry.recipientHashes === null)).toBe(
      true
    );
    expect(text).not.toContain(CIPHER);
    expect(text).not.toMatch(/k1:[0-9a-f]{64}/);
  });

  test("a dry run counts and changes nothing", async () => {
    expect(await state()).toEqual(RESTORED);

    const run = replay();

    expect(run.output).toContain(
      "telegram_support_consent_withdrawn: would_stop=1 missing=1"
    );
    expect(run.output).toContain(
      "telegram_marketing_consent_withdrawn: would_stop=2"
    );
    expect(run.output).toContain(
      "telegram_transactional_consent_withdrawn: would_stop=1"
    );
    expect(run.output).toContain("telegram_binding_ended: would_stop=2");
    expect(run.exitCode).toBe(0);
    expect(await state()).toEqual(RESTORED);
  }, 60_000);

  test("the replay of one tenant cannot reach a record of another", async () => {
    const [other] = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('tg-stops-2437-other', 'Invented Other') RETURNING id
    `) as { id: string }[];
    const app = new Bun.SQL(appRoleUrlForDatabase(LIVE), { max: 1 });

    try {
      await app.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${other!.id}, true)`;

        expect(
          await replayTelegramConsentWithdrawal(
            tx,
            other!.id,
            world.owner.tenantUserId,
            ids.leaver,
            "support",
            { correlationId: "isolation", withdrawnAt: new Date() }
          )
        ).toBe("missing");
        expect(
          await replayTelegramBindingEnd(
            tx,
            other!.id,
            world.owner.tenantUserId,
            ids.binding,
            "isolation"
          )
        ).toBe("missing");
      });
    } finally {
      await app.end();
    }
    expect(await state()).toEqual(RESTORED);
  });

  test("apply stops them again, and a second run changes nothing", async () => {
    const first = replay("--apply");

    expect(first.output).toContain(
      "telegram_support_consent_withdrawn: stopped=1 missing=1"
    );
    expect(first.output).toContain(
      "telegram_marketing_consent_withdrawn: stopped=2"
    );
    expect(first.output).toContain(
      "telegram_transactional_consent_withdrawn: stopped=1"
    );
    expect(first.output).toContain("telegram_binding_ended: stopped=2");
    expect(first.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);

    // Opted in again after the replay: a second run leaves it.
    await consent(live, world.tenantId, ids.leaver, "support", "opt_in");

    const second = replay("--apply");

    expect(second.output).toContain(
      "telegram_support_consent_withdrawn: already=1 missing=1"
    );
    expect(second.output).not.toContain("stopped=");
    expect(await state()).toEqual({
      ...STOPPED,
      leaver: "stopped marketing:opt_out support:opt_in"
    });
  }, 120_000);

  test("sql/1901 adds nothing to what the triggers listed", async () => {
    const before = await telegramEntries(world.tenantId);

    await admin().unsafe(
      readFileSync(
        path.join(
          ROOT,
          "sql",
          "1901_awcms_executed_erasures_telegram_backfill.sql"
        ),
        "utf8"
      )
    );

    expect(before.length).toBe(7);
    expect(await telegramEntries(world.tenantId)).toEqual(before);
  });

  test("sql/1901 lists what is stopped now, per tenant", async () => {
    const [other] = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('tg-stops-2437-backfill', 'Invented Backfill') RETURNING id
    `) as { id: string }[];
    const tenantId = other!.id;
    const contactId = crypto.randomUUID();
    const bindingId = crypto.randomUUID();

    // As rows written before sql/1900: no trigger runs.
    await admin().begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await consent(tx, tenantId, contactId, "support", "opt_out");
      // Opted in again later: not listed.
      await consent(tx, tenantId, contactId, "marketing", "opt_out");
      await consent(tx, tenantId, contactId, "marketing", "opt_in");
      await tx`
        INSERT INTO awcms_telegram_bindings
          (id, tenant_id, principal_id, status, chat_hash, hash_key_id,
           chat_masked, revoked_at, revoke_cause)
        VALUES (${bindingId}, ${tenantId}, ${crypto.randomUUID()}, 'revoked',
                ${`k1:${"9".repeat(64)}`}, 'k1', 'tg-0000', now(), 'admin')
      `;

      // Older than the 400 days the ledger keeps: not listed.
      const old = new Date(Date.now() - 401 * 86_400_000);

      await tx`
        INSERT INTO awcms_telegram_engagement_consents
          (tenant_id, contact_id, purpose, action, method, occurred_at,
           recorded_at)
        VALUES (${tenantId}, ${crypto.randomUUID()}, 'support', 'opt_out',
                'stop_command', ${old}, ${old})
      `;
      await tx`
        INSERT INTO awcms_telegram_bindings
          (tenant_id, principal_id, status, chat_hash, hash_key_id,
           chat_masked, revoked_at, revoke_cause)
        VALUES (${tenantId}, ${crypto.randomUUID()}, 'revoked',
                ${`k1:${"8".repeat(64)}`}, 'k1', 'tg-0000', ${old}, 'admin')
      `;
    });
    expect(await telegramEntries(tenantId)).toEqual([]);

    await admin().unsafe(
      readFileSync(
        path.join(
          ROOT,
          "sql",
          "1901_awcms_executed_erasures_telegram_backfill.sql"
        ),
        "utf8"
      )
    );

    expect(
      (await telegramEntries(tenantId)).map((entry) =>
        entry.split(" ").slice(0, 2).join(" ")
      )
    ).toEqual([
      `telegram_binding_ended ${bindingId}`,
      `telegram_support_consent_withdrawn ${contactId}`
    ]);
  });
});
