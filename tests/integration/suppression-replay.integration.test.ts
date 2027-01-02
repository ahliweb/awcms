/**
 * Issue #2437, ADR-0210 section 7: an address or a number put on a suppression
 * list after a backup is on it again once the backup is restored and
 * `erasures:replay` has run. A backup is taken, recipients are suppressed, the
 * list is exported, the backup is restored into a copy and the command runs
 * against that copy as `awcms_app`. `sql/1701` and a suppression whose entry
 * cannot be written are checked on the source.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
const LIVE = "suppression_replay_2437";
const fx = createCrmFixture("supps-2437");
const { admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

const hash = (char: string) => `k1:${char.repeat(64)}`;
/** Invented stored hashes, one per recipient. */
const HASH = {
  kept: hash("1"),
  lifted: hash("2"),
  widenedMail: hash("3"),
  blocked: hash("4"),
  optedOut: hash("5"),
  reported: hash("6"),
  unkeyed: "7".repeat(64),
  unknownKey: `k9:${"8".repeat(64)}`,
  otherTenant: hash("9"),
  widenedChat: hash("a"),
  dead: hash("b"),
  manual: hash("c")
};

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
let otherTenantId = "";
const ring = () => `k1:${randomBytes(32).toString("base64")}`;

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
      `--actor=supps-2437:${world.owner.tenantUserId}`,
      ...args
    ],
    {
      cwd: ROOT,
      env: {
        ...baseEnv(),
        DATABASE_URL: appRoleUrlForDatabase(LIVE),
        ERASURE_REPLAY_OWNER_DATABASE_URL: liveUrl(),
        BACKUP_ALLOW_PLAINTEXT: "1",
        // Invented. Only the key ids have to match the stored hashes.
        EMAIL_RECIPIENT_HASH_KEYS: ring(),
        WHATSAPP_RECIPIENT_HASH_KEYS: ring()
      }
    }
  );

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString()
  };
}

async function mail(
  sql: Bun.SQL,
  recipientHash: string,
  reason: "manual" | "unsubscribed" | "bounced" = "manual",
  options: { tenantId?: string; reported?: boolean } = {}
): Promise<void> {
  await sql`
    INSERT INTO awcms_email_suppression_list
      (tenant_id, recipient_hash, recipient_masked, reason, source,
       provider_event_id)
    VALUES (${options.tenantId ?? world.tenantId}, ${recipientHash},
            'i***@example.test', ${reason},
            ${options.reported ? "provider_report" : "operator"},
            ${options.reported ? crypto.randomUUID() : null})
  `;
}

async function chat(
  sql: Bun.SQL,
  recipientHash: string,
  reason: "manual" | "stop_reply" | "hard_failure"
): Promise<void> {
  await sql`
    INSERT INTO awcms_whatsapp_suppressions
      (tenant_id, recipient_hash, recipient_masked, reason)
    VALUES (${world.tenantId}, ${recipientHash}, '****0000', ${reason})
  `;
}

async function unlist(
  table: "awcms_email_suppression_list" | "awcms_whatsapp_suppressions",
  recipientHash: string
): Promise<void> {
  await admin()`
    DELETE FROM ${admin()(table)} WHERE recipient_hash = ${recipientHash}
  `;
}

/** What the restored copy holds: `tenant hash reason source`, per list. */
async function state(): Promise<string[]> {
  const rows = (await live`
    SELECT tenant_id = ${world.tenantId} AS own, 'mail' AS list,
           recipient_hash, reason, source
    FROM awcms_email_suppression_list
    UNION ALL
    SELECT tenant_id = ${world.tenantId}, 'chat', recipient_hash, reason, '-'
    FROM awcms_whatsapp_suppressions
  `) as {
    own: boolean;
    list: string;
    recipient_hash: string;
    reason: string;
    source: string;
  }[];

  return rows
    .map(
      (row) =>
        `${row.own ? "own" : "other"} ${row.list} ${row.recipient_hash} ${row.reason} ${row.source}`
    )
    .sort();
}

const mailRow = (recipientHash: string, reason: string) =>
  `own mail ${recipientHash} ${reason} operator`;
const chatRow = (recipientHash: string, reason: string) =>
  `own chat ${recipientHash} ${reason} -`;

const RESTORED = [
  mailRow(HASH.kept, "manual"),
  mailRow(HASH.lifted, "manual"),
  mailRow(HASH.widenedMail, "unsubscribed"),
  // Added to the copy itself, and reaching further than the list says.
  mailRow(HASH.optedOut, "bounced"),
  chatRow(HASH.widenedChat, "stop_reply")
].sort();

const REPLAYED = [
  mailRow(HASH.kept, "manual"),
  mailRow(HASH.lifted, "manual"),
  mailRow(HASH.widenedMail, "manual"),
  mailRow(HASH.blocked, "manual"),
  mailRow(HASH.optedOut, "bounced"),
  mailRow(HASH.reported, "unsubscribed"),
  chatRow(HASH.widenedChat, "hard_failure"),
  chatRow(HASH.dead, "hard_failure"),
  chatRow(HASH.manual, "manual")
].sort();

/** The suppression entries of the ledger, as `tenant kind hash`. */
async function listed(): Promise<string[]> {
  const rows = (await admin()`
    SELECT tenant_id = ${world.tenantId} AS own, kind, recipient_hashes
    FROM awcms_executed_erasures
    WHERE kind LIKE '%suppressed%' AND kind NOT LIKE 'newsletter%'
  `) as { own: boolean; kind: string; recipient_hashes: string }[];

  return rows
    .map(
      (row) =>
        `${row.own ? "own" : "other"} ${row.kind} ${row.recipient_hashes}`
    )
    .sort();
}

suite("erasures:replay puts suppressions back (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("supps-2437");
    directory = mkdtempSync(path.join(tmpdir(), "supps-"));
    const [other] = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('supps-2437-other', 'Invented Other') RETURNING id
    `) as { id: string }[];
    otherTenantId = other!.id;

    await mail(admin(), HASH.kept);
    await mail(admin(), HASH.lifted);
    await mail(admin(), HASH.widenedMail, "unsubscribed");
    await chat(admin(), HASH.widenedChat, "stop_reply");

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);

    // Taken off after the backup. A removal is not repeated.
    await unlist("awcms_email_suppression_list", HASH.lifted);
    // Made stronger after the backup.
    await unlist("awcms_email_suppression_list", HASH.widenedMail);
    await mail(admin(), HASH.widenedMail);
    await unlist("awcms_whatsapp_suppressions", HASH.widenedChat);
    await chat(admin(), HASH.widenedChat, "hard_failure");
    await mail(admin(), HASH.blocked);
    await mail(admin(), HASH.optedOut, "unsubscribed");
    await mail(admin(), HASH.reported, "bounced", { reported: true });
    await mail(admin(), HASH.unkeyed);
    await mail(admin(), HASH.unknownKey);
    await mail(admin(), HASH.otherTenant, "manual", {
      tenantId: otherTenantId
    });
    await chat(admin(), HASH.dead, "hard_failure");
    await chat(admin(), HASH.manual, "manual");
    script("export-erasures.sh");

    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    await admin().unsafe(`CREATE DATABASE ${LIVE}`);
    const restored = Bun.spawnSync(
      ["pg_restore", `--dbname=${liveUrl()}`, file(/\.dump$/)],
      { env: baseEnv() }
    );

    expect(restored.stderr.toString()).not.toContain("error:");
    live = new Bun.SQL(liveUrl(), { max: 2 });
    await mail(live, HASH.optedOut, "bounced");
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

  test("the list holds hashes and no address or number", () => {
    const text = readFileSync(file(/\.erasures\.jsonl$/), "utf8");

    expect(text).toContain(HASH.blocked);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("****");
  });

  test("an unkeyed hash is not listed and the ledger refuses one", async () => {
    const text = readFileSync(file(/\.erasures\.jsonl$/), "utf8");

    expect(text).not.toContain(HASH.unkeyed);
    await expect(
      (async () => {
        await admin()`
          INSERT INTO awcms_executed_erasures
            (tenant_id, kind, target_id, recipient_hashes)
          VALUES (${world.tenantId}, 'email_suppressed_all',
                  ${crypto.randomUUID()}, ${HASH.unkeyed})
        `;
      })()
    ).rejects.toThrow("awcms_executed_erasures_hashes_check");
  });

  test("a dry run counts and changes nothing", async () => {
    expect(await state()).toEqual(RESTORED);

    const run = replay();

    expect(run.output).toContain(
      "email_suppressed_all: would_stop=2 already=2 no_actor=1 manual=1"
    );
    expect(run.output).toContain(
      "email_suppressed_except_security: would_stop=1 already=2"
    );
    expect(run.output).toContain("whatsapp_suppressed_all: would_stop=2");
    expect(run.output).toContain(
      "whatsapp_suppressed_except_security: would_stop=1 already=1"
    );
    expect(run.exitCode).toBe(2);
    expect(await state()).toEqual(RESTORED);
  }, 60_000);

  test("apply puts them back, lifts nothing and prints no hash", async () => {
    const run = replay("--apply");

    expect(run.output).toContain(
      "email_suppressed_all: stopped=2 already=2 no_actor=1 manual=1"
    );
    expect(run.output).toContain("EMAIL_RECIPIENT_HASH_KEYS, set it");
    expect(run.output).toContain("open: 2");
    expect(run.exitCode).toBe(2);
    for (const value of Object.values(HASH)) {
      expect(run.output).not.toContain(value.slice(-64));
    }
    expect(await state()).toEqual(REPLAYED);
  }, 60_000);

  test("a second run changes nothing, also after a removal", async () => {
    await live`
      DELETE FROM awcms_email_suppression_list
      WHERE recipient_hash = ${HASH.blocked}
    `;

    const run = replay("--apply");

    expect(run.output).toContain(
      "email_suppressed_all: already=4 no_actor=1 manual=1"
    );
    expect(run.output).not.toContain("stopped=");
    expect(await state()).toEqual(
      REPLAYED.filter((row) => !row.includes(HASH.blocked))
    );
  }, 60_000);

  test("sql/1701 lists what is suppressed now, per tenant, and once", async () => {
    await admin()`
      DELETE FROM awcms_executed_erasures
      WHERE kind LIKE 'email_suppressed%' OR kind LIKE 'whatsapp_suppressed%'
    `;
    const backfill = readFileSync(
      path.join(
        ROOT,
        "sql",
        "1701_awcms_executed_erasures_suppressions_backfill.sql"
      ),
      "utf8"
    );

    await admin().unsafe(backfill);
    await admin().unsafe(backfill);

    const own = (kind: string, value: string) => `own ${kind} ${value}`;

    expect(await listed()).toEqual(
      [
        own("email_suppressed_all", HASH.kept),
        own("email_suppressed_all", HASH.widenedMail),
        own("email_suppressed_all", HASH.blocked),
        own("email_suppressed_all", HASH.unknownKey),
        own("email_suppressed_except_security", HASH.optedOut),
        own("email_suppressed_except_security", HASH.reported),
        `other email_suppressed_all ${HASH.otherTenant}`,
        own("whatsapp_suppressed_all", HASH.widenedChat),
        own("whatsapp_suppressed_all", HASH.dead),
        own("whatsapp_suppressed_except_security", HASH.manual)
      ].sort()
    );
  });

  test("a suppression whose entry cannot be written does not happen", async () => {
    await admin()`
      REVOKE INSERT ON awcms_executed_erasures FROM awcms_erasure_recorder
    `;

    try {
      await expect(mail(admin(), hash("d"))).rejects.toThrow(
        "permission denied"
      );
      await expect(chat(admin(), hash("d"), "manual")).rejects.toThrow(
        "permission denied"
      );
    } finally {
      await admin()`
        GRANT INSERT ON awcms_executed_erasures TO awcms_erasure_recorder
      `;
    }
  });
});
