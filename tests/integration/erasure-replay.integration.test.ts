/**
 * Issue #2404: `bun run erasures:replay` against a restored PostgreSQL. A backup
 * is taken, records are erased, the list is exported, the backup is restored
 * into a copy and the command runs against that copy as `awcms_app`.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`; the encrypted
 * case also needs `age`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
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
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import {
  parseRecipientHashKeys,
  recipientHashes
} from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";

import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";

const ROOT = path.join(import.meta.dir, "..", "..");
const LIVE = "erasure_replay_2404";
const RING = `k1:${randomBytes(32).toString("base64")}`;
const fx = createCrmFixture("replay-2404");
const { call, admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
const ids = {
  lead: "",
  note: "",
  submission: "",
  contact: "",
  actor: "",
  requester: "",
  subjectLater: "",
  subjectPending: "",
  pendingRequest: "",
  subjectSweep: "",
  proposal: "",
  hash: "",
  oldHash: `k1:${"e".repeat(64)}`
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

function script(name: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(
    ["bash", path.join(ROOT, "deploy", "backup", name)],
    {
      env: { ...baseEnv(), DATABASE_URL: process.env.DATABASE_URL!, ...env }
    }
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

function replay(
  args: string[],
  env: Record<string, string> = {},
  list = file(/^awcms_.*\.erasures\.jsonl$/)
) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "erasure-replay.ts"),
      `--list=${list}`,
      `--backup=${file(/\.dump$/)}`,
      ...args
    ],
    {
      cwd: ROOT,
      env: {
        ...baseEnv(),
        DATABASE_URL: appRoleUrlForDatabase(LIVE),
        ERASURE_REPLAY_OWNER_DATABASE_URL: liveUrl(),
        BACKUP_ALLOW_PLAINTEXT: "1",
        WHATSAPP_RECIPIENT_HASH_KEYS: RING,
        ...env
      }
    }
  );

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString()
  };
}

type Entry = Record<string, string | null>;

const entry = (kind: string, fields: Entry): Entry => ({
  tenant_id: world.tenantId,
  kind,
  id: null,
  scope: null,
  subject_tenant_user_id: null,
  recipient_hashes: null,
  executed_at: "2999-01-01T00:00:00.000000Z",
  ...fields
});

/** The exported list with more entries, sealed again. */
function withEntries(more: Entry[]): string {
  const lines = readFileSync(file(/^awcms_.*\.erasures\.jsonl$/), "utf8")
    .trim()
    .split("\n");
  const trailer = JSON.parse(lines.pop()!) as {
    count: number;
    manual_repeat: number;
  };
  const manual = more.filter(
    (e) => e.kind === "whatsapp_recipient" && e.recipient_hashes === null
  ).length;
  const text = `${[
    ...lines,
    ...more.map((e) => JSON.stringify(e)),
    JSON.stringify({
      count: trailer.count + more.length,
      manual_repeat: trailer.manual_repeat + manual
    })
  ].join("\n")}\n`;
  const target = path.join(directory, "more.erasures.jsonl");

  writeFileSync(target, text);
  writeFileSync(
    `${target}.sha256`,
    `${new Bun.CryptoHasher("sha256").update(text).digest("hex")}  more\n`
  );

  return target;
}

const START = "2026-12-28T01:02:03.000Z";

/** The outbound hold of the restored copy (Issue #2437), as stored. */
async function hold(): Promise<string | null> {
  const [row] = (await live`
    SELECT (SELECT split_part(entry, '=', 2) || coalesce(
              nullif('=' || split_part(entry, '=', 3), '='), '')
            FROM unnest(s.setconfig) AS entry
            WHERE entry LIKE 'awcms.outbound_hold=%') AS value
    FROM pg_db_role_setting AS s
    JOIN pg_database AS d ON d.oid = s.setdatabase
    WHERE d.datname = current_database() AND s.setrole = 0
  `) as { value: string | null }[];

  return row?.value ?? null;
}

async function setHold(value: string | null): Promise<void> {
  await live.unsafe(
    value === null
      ? `ALTER DATABASE ${LIVE} RESET awcms.outbound_hold`
      : `ALTER DATABASE ${LIVE} SET awcms.outbound_hold = '${value}'`
  );
}

function release(...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "outbound-release.ts"),
      ...args
    ],
    { cwd: ROOT, env: { ...baseEnv(), DATABASE_URL: liveUrl() } }
  );

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString()
  };
}

const actorArg = () => `--actor=replay-2404:${ids.actor}`;

/** Everything a replay may write. */
async function snapshot(): Promise<Record<string, unknown>> {
  const [row] = (await live`
    SELECT
      (SELECT status FROM awcms_crm_leads WHERE id = ${ids.lead}) AS lead,
      (SELECT body FROM awcms_crm_lead_notes WHERE id = ${ids.note}) AS note,
      (SELECT status FROM awcms_engagement_submissions
        WHERE id = ${ids.submission}) AS submission,
      (SELECT state FROM awcms_telegram_engagement_contacts
        WHERE id = ${ids.contact}) AS contact,
      (SELECT status FROM awcms_subject_requests
        WHERE id = ${ids.pendingRequest}) AS request,
      (SELECT string_agg(p.display_name, ',' ORDER BY tu.id = ${ids.subjectPending})
         FROM awcms_tenant_users tu
         JOIN awcms_identities i ON i.id = tu.identity_id
         JOIN awcms_profiles p ON p.id = i.profile_id
        WHERE tu.id IN (${ids.subjectLater}, ${ids.subjectPending})) AS names,
      (SELECT recipient_masked FROM awcms_whatsapp_consents
        WHERE recipient_hash = ${ids.hash}) AS consent,
      (SELECT count(*)::int FROM awcms_executed_erasures) AS listed,
      (SELECT count(*)::int FROM awcms_audit_events) AS audits,
      (SELECT count(*)::int FROM awcms_domain_events) AS events
  `) as Record<string, unknown>[];

  return { ...row! };
}

async function seedUser(name: string): Promise<string> {
  const [row] = (await admin()`
    WITH profile AS (
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${world.tenantId}, 'person', ${name}) RETURNING id
    ), identity AS (
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${world.tenantId}::uuid, id, ${`${name}@example.test`}, 'hash'
      FROM profile RETURNING id
    )
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    SELECT ${world.tenantId}::uuid, id FROM identity RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function seedChannelRecords(): Promise<void> {
  const [submission] = (await admin()`
    WITH source AS (
      INSERT INTO awcms_engagement_sources
        (tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
      VALUES (${world.tenantId}, 'replay', 'Replay', 'v1',
              ${`k1:${"b".repeat(64)}`}, 'abcdef')
      RETURNING id
    )
    INSERT INTO awcms_engagement_submissions
      (tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
       origin_host, origin_via, challenge_outcome, consent_purposes,
       consent_copy_version, consent_at, contact_encrypted, email_hash)
    SELECT ${world.tenantId}::uuid, id, 'replay-event-1', 'contact',
           'personal', now(), 'site.example.test', 'origin', 'not_required',
           ARRAY['respond_to_inquiry'], 'v1', now(), 'sealed',
           ${`k1:${"c".repeat(64)}`}
    FROM source
    RETURNING id
  `) as { id: string }[];
  const [contact] = (await admin()`
    WITH account AS (
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode)
      VALUES (${world.tenantId}, 'telegram', 'bot', 'replay-bot', 'Replay bot',
              'bot_token')
      RETURNING id
    )
    INSERT INTO awcms_telegram_engagement_contacts
      (tenant_id, account_id, contact_hash, chat_ciphertext)
    SELECT ${world.tenantId}::uuid, id, ${`k1:${"d".repeat(64)}`},
           'v2:k1:aaaa:bbbb:cccc'
    FROM account
    RETURNING id
  `) as { id: string }[];

  ids.submission = submission!.id;
  ids.contact = contact!.id;
  await admin()`
    INSERT INTO awcms_telegram_engagement_consents
      (tenant_id, contact_id, purpose, action, method, occurred_at)
    VALUES (${world.tenantId}, ${ids.contact}, 'support', 'opt_in',
            'start_command', now())
  `;
}

suite("erasures:replay after a restore (Issue #2404)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("replay-2404");
    directory = mkdtempSync(path.join(tmpdir(), "replay-"));

    ids.actor = await seedUser("actor");
    ids.requester = await seedUser("requester");
    ids.subjectLater = await seedUser("later");
    ids.subjectPending = await seedUser("pending");
    ids.lead = (
      await fx.lead(world.owner.token, world.pipe.a, "Replayed lead", null)
    ).id as string;
    const other = (
      await fx.lead(world.owner.token, world.pipe.a, "Kept lead", null)
    ).id as string;
    const [note] = (await admin()`
      INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
      VALUES (${world.tenantId}, ${other}, 'a note', ${ids.actor})
      RETURNING id
    `) as { id: string }[];
    ids.note = note!.id;
    const [pending] = (await admin()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason,
         requested_by)
      VALUES (${world.tenantId}, ${ids.subjectPending}, 'erasure',
              'pending_approval', 'asked', ${ids.requester})
      RETURNING id
    `) as { id: string }[];
    ids.pendingRequest = pending!.id;
    ids.subjectSweep = await seedUser("sweep");
    await admin()`
      UPDATE awcms_tenant_users SET status = 'inactive'
      WHERE id = ${ids.subjectSweep}
    `;
    const [proposal] = (await admin()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason,
         requested_by, origin, scope)
      VALUES (${world.tenantId}, ${ids.subjectSweep}, 'erasure',
              'pending_approval', 'inactive for 90 days', NULL,
              'retention_sweep', 'account_class')
      RETURNING id
    `) as { id: string }[];
    ids.proposal = proposal!.id;
    const ring = parseRecipientHashKeys({
      WHATSAPP_RECIPIENT_HASH_KEYS: RING
    } as NodeJS.ProcessEnv);

    if (!ring.ok) throw new Error(ring.reason);
    ids.hash = recipientHashes(
      world.tenantId,
      { kind: "phone", value: "+628120000001" },
      ring
    ).all[0]!;
    await admin()`
      INSERT INTO awcms_whatsapp_consents
        (tenant_id, recipient_hash, recipient_masked, purpose, status, source)
      VALUES (${world.tenantId}, ${ids.hash}, '***0001', 'marketing', 'granted',
              'operator')
    `;

    // Two messages to the erased number: one under the listed key, one under a
    // key that has left the ring.
    for (const [key, hash] of [
      ["listed-key", ids.hash],
      ["retired-key", `gone:${"f".repeat(64)}`]
    ]) {
      await admin()`
        INSERT INTO awcms_whatsapp_messages
          (tenant_id, idempotency_key, template_key, template_version, purpose,
           recipient, recipient_hash, recipient_masked, body, status)
        VALUES (${world.tenantId}, ${key!}, 'replay.notice', 1,
                'transactional', '+628120000001', ${hash!}, '***0001',
                'a message', 'sent')
      `;
    }
    // An erasure by number that the backup already holds.
    await admin()`
      INSERT INTO awcms_executed_erasures (tenant_id, kind, recipient_hashes)
      VALUES (${world.tenantId}, 'whatsapp_recipient', ${ids.oldHash})
    `;

    await seedChannelRecords();

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);

    // Erased after the backup.
    expect(
      (
        await call(anonymizeLead, {
          method: "POST",
          path: `${BASE}/leads/${ids.lead}/anonymize`,
          params: { id: ids.lead },
          token: world.wide.token
        })
      ).status
    ).toBe(200);
    await admin()`
      UPDATE awcms_crm_lead_notes
      SET body = NULL, erased_at = now(), erase_reason = 'deleted',
          erased_by = created_by
      WHERE id = ${ids.note}
    `;
    await admin()`
      UPDATE awcms_subject_requests
      SET status = 'completed', decided_by = ${ids.actor}, decided_at = now(),
          completed_at = now()
      WHERE id = ${ids.pendingRequest}
    `;
    await admin()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason,
         requested_by, decided_by, decided_at, completed_at)
      VALUES (${world.tenantId}, ${ids.subjectLater}, 'erasure', 'completed',
              'asked', ${ids.requester}, ${ids.actor}, now(), now())
    `;
    await admin()`
      INSERT INTO awcms_executed_erasures (tenant_id, kind, recipient_hashes)
      VALUES (${world.tenantId}, 'whatsapp_recipient', ${ids.hash})
    `;
    // A withdrawn submission and an ended Telegram contact, as their routes
    // leave them: the triggers list both.
    await admin()`
      UPDATE awcms_engagement_submissions
      SET status = 'withdrawn', withdrawn_at = now(),
          withdrawal_reason = 'data_subject_request', contact_encrypted = NULL,
          email_hash = NULL, email_masked = NULL
      WHERE id = ${ids.submission}
    `;
    await admin()`
      UPDATE awcms_telegram_engagement_contacts
      SET state = 'ended', ended_at = now(), chat_ciphertext = NULL,
          masked_label = NULL
      WHERE id = ${ids.contact}
    `;
    script("export-erasures.sh");

    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    await admin().unsafe(`CREATE DATABASE ${LIVE}`);
    const restored = Bun.spawnSync(
      ["pg_restore", `--dbname=${liveUrl()}`, file(/\.dump$/)],
      { env: baseEnv() }
    );
    expect(restored.exitCode).toBe(0);
    live = new Bun.SQL(liveUrl());
  }, 300_000);

  afterAll(async () => {
    if (!world) return;
    await live?.close();
    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    rmSync(directory, { recursive: true, force: true });
    restoreCrmEnv();
    await teardownHandlerDatabase();
    await teardownIntegrationDatabase();
  });

  test("a dry run counts and changes nothing", async () => {
    if (!world) return;
    const before = await snapshot();
    const run = replay([actorArg()]);

    expect(run.output).toContain("DRY RUN");
    expect(run.output).toContain("crm_lead: would_erase=1");
    expect(run.output).toContain("subject_request: would_erase=2");
    expect(run.output).toContain("form_submission: would_erase=1");
    expect(run.output).toContain("telegram_contact: would_erase=1");
    expect(run.output).toContain(
      "whatsapp_recipient: would_erase=1 in_backup=1"
    );
    expect(run.output).toContain("active legal holds in the listed tenants: 0");
    expect(run.output).toContain("WARNING: the list is not encrypted");
    expect(run.output).toContain("WARNING: the list holds no revocation");
    expect(run.exitCode).toBe(0);
    expect(await snapshot()).toEqual(before);
    for (const id of [ids.lead, ids.subjectLater, ids.hash, world.tenantId]) {
      expect(run.output).not.toContain(id);
    }
  });

  test("missing records are counted, and what stays open is reported", () => {
    if (!world) return;
    const list = withEntries([
      entry("crm_lead", { id: crypto.randomUUID() }),
      entry("crm_lead_note", { id: crypto.randomUUID() }),
      entry("form_submission", { id: crypto.randomUUID() }),
      entry("telegram_contact", { id: crypto.randomUUID() }),
      entry("subject_request", {
        id: crypto.randomUUID(),
        scope: "full",
        subject_tenant_user_id: crypto.randomUUID()
      }),
      entry("crm_lead", {
        tenant_id: crypto.randomUUID(),
        id: crypto.randomUUID()
      }),
      entry("whatsapp_recipient", {}),
      entry("whatsapp_recipient", {
        recipient_hashes: `gone:${"a".repeat(64)}`
      }),
      entry("whatsapp_recipient", {
        recipient_hashes: ids.hash,
        executed_at: "2000-01-01T00:00:00.000000Z"
      })
    ]);
    const run = replay([actorArg()], {}, list);

    expect(run.output).toContain("form_submission: would_erase=1 missing=1");
    expect(run.output).toContain("telegram_contact: would_erase=1 missing=1");
    expect(run.output).toContain("crm_lead_note: would_erase=1 missing=1");
    expect(run.output).toMatch(
      /crm_lead: would_erase=1 missing=1 unknown_tenant=1/
    );
    expect(run.output).toMatch(/subject_request: would_erase=2 missing=1/);
    expect(run.output).toMatch(
      /whatsapp_recipient: would_erase=1 already=1 in_backup=1 unconfirmed=1 manual=1/
    );
    expect(run.output).toContain("not in the restored ledger");
    expect(run.output).toContain("is not in WHATSAPP_RECIPIENT_HASH_KEYS");
    expect(run.exitCode).toBe(2);
    expect(run.output).not.toContain("a".repeat(64));
  });

  test("an unknown tenant alone leaves the run open", () => {
    if (!world) return;
    const list = withEntries([
      entry("crm_lead", {
        tenant_id: crypto.randomUUID(),
        id: crypto.randomUUID()
      })
    ]);
    const run = replay([actorArg()], {}, list);

    expect(run.output).toContain("open: 1");
    expect(run.exitCode).toBe(2);
  });

  test("a request that does not match its entry fails", () => {
    if (!world) return;
    const list = withEntries([
      entry("subject_request", {
        id: ids.pendingRequest,
        scope: "account_class",
        subject_tenant_user_id: ids.subjectLater
      })
    ]);
    const run = replay([actorArg()], {}, list);

    expect(run.output).toContain("does not match the entry");
    expect(run.output).toMatch(/subject_request: would_erase=2 failed=1/);
    expect(run.exitCode).toBe(1);
  });

  test("a list of another database is refused", () => {
    if (!world) return;
    const other = path.join(directory, "other.erasures.jsonl");
    const text = readFileSync(
      file(/^awcms_.*\.erasures\.jsonl$/),
      "utf8"
    ).replace(/("source_database" : ")[^"]*/, "$1another_database");

    writeFileSync(other, text);
    writeFileSync(
      `${other}.sha256`,
      `${new Bun.CryptoHasher("sha256").update(text).digest("hex")}  other\n`
    );
    const run = replay([actorArg()], {}, other);

    expect(run.output).toContain("another database");
    expect(run.exitCode).toBe(1);

    // A renamed database is accepted only by its exact name, and said so.
    const wrong = replay(
      [actorArg(), "--accept-source-database=some_name"],
      {},
      other
    );
    const accepted = replay(
      [actorArg(), "--accept-source-database=another_database"],
      {},
      other
    );

    expect(wrong.exitCode).toBe(1);
    expect(accepted.output).toContain(
      "WARNING: accepted a list of the database another_database"
    );
    expect(accepted.exitCode).toBe(0);
  });

  test("an actor who is not an active user of the tenant is refused", async () => {
    if (!world) return;
    const before = await snapshot();
    await live`
      UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${ids.actor}
    `;
    const run = replay(["--apply", actorArg()]);
    await live`
      UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${ids.actor}
    `;

    expect(run.output).toContain("actor_not_allowed=");
    expect(run.exitCode).toBe(2);
    expect(await snapshot()).toEqual(before);
  });

  test("a tenant without a named actor stays open", async () => {
    if (!world) return;
    const before = await snapshot();
    const run = replay(["--apply"]);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain("no_actor=");
    expect(await snapshot()).toEqual(before);
  });

  test("a legal hold in the restored database wins", async () => {
    if (!world) return;
    const [hold] = (await live`
      INSERT INTO awcms_data_lifecycle_legal_holds
        (tenant_id, scope_description, reason, authority_reference, status,
         starts_at, requested_by)
      VALUES (${world.tenantId}, 'all records of the dispute',
              'open dispute, keep the records', 'CASE-1', 'active', now(),
              ${ids.actor})
      RETURNING id
    `) as { id: string }[];
    expect(replay([actorArg()]).output).toContain(
      "active legal holds in the listed tenants: 1"
    );
    const before = await snapshot();
    const run = replay(["--apply", actorArg()]);

    expect(run.output).toContain("crm_lead: held=1");
    expect(run.output).toContain("subject_request: held=2");
    expect(run.output).toContain("whatsapp_recipient: in_backup=1 held=1");
    expect(run.exitCode).toBe(2);
    // A hold stops the erasure of a contact, not the withdrawal.
    expect(run.output).toContain("telegram_contact: held_withdrawn=1");
    const during = await snapshot();
    // The opt-out is evidence, an event and an audit record; nothing else moved.
    expect({
      ...during,
      audits: before.audits,
      events: before.events,
      listed: before.listed
    }).toEqual(before as never);
    // The opt-out is listed, so it is repeated after another restore (#2437).
    expect(during.listed).toBe((before.listed as number) + 1);
    expect(during.audits).toBe((before.audits as number) + 1);
    expect(during.events).toBe((before.events as number) + 1);
    const purposes = (await live`
      SELECT action FROM awcms_telegram_engagement_consents
      WHERE contact_id = ${ids.contact} AND purpose = 'support'
      ORDER BY evidence_seq
    `) as { action: string }[];
    expect(purposes.map((row) => row.action)).toEqual(["opt_in", "opt_out"]);

    // A second run has nothing left to withdraw and audits nothing.
    const again = replay(["--apply", actorArg()]);
    expect(again.output).toContain("telegram_contact: held_withdrawn=1");
    expect(again.exitCode).toBe(2);
    expect(await snapshot()).toEqual(during);
    await live`
      UPDATE awcms_data_lifecycle_legal_holds
      SET status = 'released', released_by = ${ids.actor},
          release_reason = 'the dispute is closed'
      WHERE id = ${hold!.id}
    `;
  });

  test("a changed list, an older list and a superuser are refused", async () => {
    if (!world) return;
    const before = await snapshot();
    const changed = path.join(directory, "changed.erasures.jsonl");
    const list = file(/^awcms_.*\.erasures\.jsonl$/);

    writeFileSync(changed, readFileSync(list));
    writeFileSync(`${changed}.sha256`, readFileSync(`${list}.sha256`, "utf8"));
    appendFileSync(changed, "{}\n");
    const tampered = replay(["--apply", actorArg()], {}, changed);

    writeFileSync(
      changed,
      readFileSync(list, "utf8").replace(/"generated_at" : "\d{4}/, (m) =>
        m.replace(/\d{4}$/, "2000")
      )
    );
    const hash = new Bun.CryptoHasher("sha256").update(readFileSync(changed));
    writeFileSync(`${changed}.sha256`, `${hash.digest("hex")}  changed\n`);
    const older = replay(["--apply", actorArg()], {}, changed);
    const superuser = replay(
      ["--apply", actorArg()],
      { DATABASE_URL: liveUrl() },
      list
    );

    expect(tampered.output).toContain("checksum");
    expect(older.output).toContain("older than the backup");
    expect(superuser.output).toContain("application role");
    for (const run of [tampered, older, superuser]) {
      expect(run.exitCode).toBe(1);
    }
    expect(await snapshot()).toEqual(before);
  });

  describe("the mark on the outbound hold (Issue #2437)", () => {
    test("only a completed --apply writes it, with the entries left open", async () => {
      if (!world) return;
      try {
        await setHold(START);

        expect(replay([actorArg()]).exitCode).toBe(0);
        expect(await hold()).toBe(START);

        const run = replay(["--apply"]);

        expect(run.exitCode).toBe(2);
        const open = Number(/^open: (\d+)$/m.exec(run.output)![1]);
        expect(open).toBeGreaterThan(0);
        expect(await hold()).toBe(`${START};open=${open}`);

        const refused = release();
        expect(refused.exitCode).toBe(1);
        expect(refused.output).toContain(`left ${open} entries open`);
        expect(await hold()).toBe(`${START};open=${open}`);
      } finally {
        await setHold(null);
      }
    });

    test("a later run that fails takes the earlier mark away", async () => {
      if (!world) return;
      try {
        await setHold(`${START};open=0`);
        const list = withEntries([
          entry("subject_request", {
            id: ids.pendingRequest,
            scope: "account_class",
            subject_tenant_user_id: ids.subjectLater
          })
        ]);
        // No actor: the other entries stay open, so only this one is tried.
        const failing = `--actor=replay-2404:${ids.requester}`;
        const before = await snapshot();
        await live`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (id, tenant_id, scope_description, reason, authority_reference,
             status, starts_at, requested_by)
          VALUES (${ids.note}, ${world.tenantId}, 'all records', 'a dispute',
                  'CASE-2', 'active', now(), ${ids.actor})
        `;
        const run = replay(["--apply", failing], {}, list);
        await live`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_by = ${ids.actor},
              release_reason = 'the dispute is closed'
          WHERE id = ${ids.note}
        `;

        expect(run.output).toContain("failed=1");
        expect(run.exitCode).toBe(1);
        expect((await snapshot()).lead).toBe(before.lead);
        expect(await hold()).toBe(START);
        expect(release().output).toContain("has not completed");
      } finally {
        await setHold(null);
      }
    });

    test("a start that cannot be read, or an owner that may not write the mark, is refused first", async () => {
      if (!world) return;
      const before = await snapshot();
      const owner = "replay_2437_owner";
      const [was] = (await live`
        SELECT pg_get_userbyid(datdba) AS name FROM pg_database
        WHERE datname = current_database()
      `) as { name: string }[];

      try {
        await setHold("yes");
        const unreadable = replay(["--apply", actorArg()]);

        expect(unreadable.output).toContain("SET awcms.outbound_hold = '");
        expect(unreadable.exitCode).toBe(1);

        await setHold(START);
        await live.unsafe(`
          CREATE ROLE ${owner} LOGIN PASSWORD 'fixture';
          GRANT ALL ON SCHEMA public TO ${owner};
          GRANT INSERT, SELECT ON awcms_executed_erasures TO ${owner};
          ALTER DATABASE ${LIVE} OWNER TO ${owner};
        `);
        const url = Object.assign(new URL(liveUrl()), {
          username: owner,
          password: "fixture"
        }).toString();
        const denied = replay(["--apply", actorArg()], {
          ERASURE_REPLAY_OWNER_DATABASE_URL: url
        });

        expect(denied.output).toContain(
          `GRANT SET ON PARAMETER awcms.outbound_hold TO ${owner}`
        );
        expect(denied.exitCode).toBe(1);
        expect(await snapshot()).toEqual(before);
        expect(await hold()).toBe(START);

        // With the grant the same owner writes the mark.
        await live.unsafe(
          `GRANT SET ON PARAMETER awcms.outbound_hold TO ${owner}`
        );
        const granted = replay(["--apply"], {
          ERASURE_REPLAY_OWNER_DATABASE_URL: url
        });

        expect(granted.exitCode).toBe(2);
        expect(await hold()).toMatch(/;open=\d+$/);
      } finally {
        await setHold(null);
        await live.unsafe(`ALTER DATABASE ${LIVE} OWNER TO ${was!.name}`);
        await live.unsafe(`
          DO $$ BEGIN
            IF to_regrole('${owner}') IS NOT NULL THEN
              REVOKE SET ON PARAMETER awcms.outbound_hold FROM ${owner};
              DROP OWNED BY ${owner};
              DROP ROLE ${owner};
            END IF;
          END $$
        `);
      }
    });
  });

  test("apply repeats every erasure, and a second run changes nothing", async () => {
    if (!world) return;
    const list = file(/^awcms_.*\.erasures\.jsonl$/);
    // The owner connection cannot write an entry back: say so and exit 1.
    await live.unsafe(`
      CREATE FUNCTION planted_refusal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_user = session_user THEN RAISE EXCEPTION 'refused'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER planted_refusal BEFORE INSERT ON awcms_executed_erasures
        FOR EACH ROW EXECUTE FUNCTION planted_refusal()
    `);
    await setHold(START);
    const unlisted = replay(["--apply", actorArg()], {}, list);
    await live.unsafe("DROP FUNCTION planted_refusal() CASCADE");

    expect(unlisted.output).toContain("could NOT be written back");
    expect(unlisted.output).toContain("SQLSTATE P0001");
    expect(unlisted.exitCode).toBe(1);
    expect(await hold()).toBe(START);

    const first = replay(["--apply", actorArg()], {}, list);

    // Only the request the ledger does not name is run again.
    expect(first.output).toContain("subject_request: erased=1 already=1");
    expect(first.exitCode).toBe(0);
    expect(await hold()).toBe(`${START};open=0`);
    const after = await snapshot();
    expect(after).toMatchObject({
      lead: "anonymized",
      note: null,
      submission: "withdrawn",
      contact: "ended",
      request: "completed"
    });
    expect(after.names).not.toContain("later");
    expect(after.names).not.toContain("pending");
    const [messages] = (await live`
      SELECT count(*)::int AS kept FROM awcms_whatsapp_messages
      WHERE recipient = '+628120000001'
    `) as { kept: number }[];
    expect(messages!.kept).toBe(0);

    // The restored ledger names everything again, with the original times of
    // the entries the command wrote itself. One more entry: the consent the
    // held replay of the contact withdrew here (#2437). The source ended its
    // contact by hand and recorded none.
    const listed = readFileSync(list, "utf8")
      .trim()
      .split("\n")
      .slice(1, -1)
      .map((line) => JSON.parse(line) as Record<string, string | null>);
    const [ledger] = (await live`
      SELECT count(*)::int AS total,
        count(*) FILTER (
          WHERE subject_tenant_user_id = ${ids.subjectLater}
            AND executed_at = ${
              listed.find((e) => e.subject_tenant_user_id === ids.subjectLater)!
                .executed_at
            }::timestamptz
        )::int AS original
      FROM awcms_executed_erasures
    `) as { total: number; original: number }[];
    expect(ledger).toEqual({ total: listed.length + 1, original: 1 });
    const [audit] = (await live`
      SELECT count(*)::int AS total FROM awcms_audit_events
      WHERE action = 'erasure.replayed'
    `) as { total: number }[];
    expect(audit!.total).toBeGreaterThanOrEqual(4);

    const settled = await snapshot();
    const second = replay(["--apply", actorArg()], {}, list);

    expect(second.output).toContain("subject_request: already=2");
    expect(second.output).toContain("form_submission: already=1");
    expect(second.exitCode).toBe(0);
    expect(await snapshot()).toEqual(settled);
    expect(await hold()).toBe(`${START};open=0`);

    // The replay was what the release waited for (Issue #2437).
    const released = release();
    expect(released.output).toContain("released.");
    expect(released.exitCode).toBe(0);
    expect(await hold()).toBeNull();

    // Without a hold there is nothing to mark, and the output says so.
    const unheld = replay(["--apply", actorArg()], {}, list);
    expect(unheld.output).toContain("no outbound hold is set");
    expect(unheld.exitCode).toBe(0);
    expect(await hold()).toBeNull();
  }, 120_000);

  // Issue #2405: the database completes a retention proposal only with the notices of an
  // approval. The replay sends none, so it erases and leaves the proposal to a person.
  test("a retention proposal that the backup still holds open is erased, and stays open", async () => {
    if (!world) return;
    const list = withEntries([
      entry("subject_request", {
        id: ids.proposal,
        scope: "account_class",
        subject_tenant_user_id: ids.subjectSweep
      })
    ]);
    const state = async () => {
      const [row] = (await live`
        SELECT r.status, p.display_name AS name,
               (SELECT count(*)::int FROM awcms_executed_erasures
                 WHERE target_id = r.id) AS listed,
               (SELECT count(*)::int FROM awcms_email_messages) AS mails
        FROM awcms_subject_requests r
        JOIN awcms_tenant_users tu ON tu.id = r.subject_tenant_user_id
        JOIN awcms_identities i ON i.id = tu.identity_id
        JOIN awcms_profiles p ON p.id = i.profile_id
        WHERE r.id = ${ids.proposal}
      `) as Record<string, unknown>[];

      return { ...row! };
    };
    const open = {
      status: "pending_approval",
      name: "sweep",
      listed: 0,
      mails: 0
    };

    expect(replay([actorArg()], {}, list).output).toContain(
      "subject_request: would_erase=1 already=2"
    );
    expect(await state()).toEqual(open);

    const run = replay(["--apply", actorArg()], {}, list);

    expect(run.output).not.toContain("failed");
    expect(run.exitCode).toBe(0);
    expect(await state()).toEqual({ ...open, name: "[erased]", listed: 1 });
    expect(replay(["--apply", actorArg()], {}, list).output).toContain(
      "subject_request: already=3"
    );
  });

  test("the review queries of the runbook run as written", async () => {
    if (!world) return;
    for (const name of ["restore-drill.md", "restore-drill.id.md"]) {
      const doc = readFileSync(path.join(ROOT, "docs", "awcms", name), "utf8");
      const block = /```sql\n\s*-- access-review[^\n]*\n([\s\S]*?)```/.exec(
        doc
      )![1]!;
      const statements = block.split(";").filter((part) => part.trim() !== "");

      expect(statements.length).toBeGreaterThan(5);
      for (const statement of statements) {
        await live.unsafe(statement.replaceAll(":since", "'2000-01-01Z'"));
      }
    }
  });

  const ageTest =
    Bun.which("age") && Bun.which("age-keygen") ? test : test.skip;

  ageTest("an encrypted list is verified and decrypted", () => {
    if (!world) return;
    const identity = path.join(directory, "identity");
    const recipients = path.join(directory, "recipients");
    const hmac = path.join(directory, "hmac");
    const made = Bun.spawnSync(["age-keygen", "-o", identity]);

    writeFileSync(
      recipients,
      `${/age1[a-z0-9]+/.exec(made.stderr.toString())![0]}\n`
    );
    writeFileSync(hmac, "a fixture key, not a secret, of some length\n");
    script("export-erasures.sh", {
      BACKUP_AGE_RECIPIENTS_FILE: recipients,
      BACKUP_HMAC_KEY_FILE: hmac
    });
    const list = file(/\.erasures\.jsonl\.age$/);
    const keys = {
      BACKUP_HMAC_KEY_FILE: hmac,
      RESTORE_AGE_IDENTITY_FILE: identity
    };

    expect(replay([actorArg()], keys, list).exitCode).toBe(0);
    const wrong = replay(
      [actorArg()],
      { ...keys, BACKUP_HMAC_KEY_FILE: recipients },
      list
    );
    expect(wrong.output).toContain("does not verify");
    expect(wrong.exitCode).toBe(1);
  });
});
