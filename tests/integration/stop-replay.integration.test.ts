/**
 * Issue #2437, ADR-0210: an opt-out or a processing restriction recorded after a
 * backup is in force again once the backup is restored and `erasures:replay` has
 * run. A backup is taken, people stop, the list is exported, the backup is
 * restored into a copy and the command runs against that copy as `awcms_app`.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
const LIVE = "stop_replay_2437";
const fx = createCrmFixture("stops-2437");
const { admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
const ids = {
  leaver: "",
  blocked: "",
  removed: "",
  stays: "",
  consent: "",
  asked: "",
  late: ""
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

function replayAs(actor: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "erasure-replay.ts"),
      `--list=${file(/\.erasures\.jsonl$/)}`,
      `--backup=${file(/\.dump$/)}`,
      `--actor=stops-2437:${actor}`,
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

const replay = (...args: string[]) =>
  replayAs(world.owner.tenantUserId, ...args);

async function seedSubscriber(name: string): Promise<string> {
  const email = `${name}@example.test`;
  const [row] = (await admin()`
    INSERT INTO awcms_newsletter_subscribers
      (tenant_id, email, email_normalized, status, confirmed_at, consent_at,
       unsubscribe_token_hash)
    VALUES (${world.tenantId}, ${email}, ${email}, 'active', now(), now(),
            ${`token-${name}`})
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function seedProfile(name: string): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${world.tenantId}, 'person', ${name}) RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function requestRestriction(profileId: string): Promise<void> {
  await admin()`
    INSERT INTO awcms_processing_restrictions
      (tenant_id, profile_id, received_at, request_note, recorded_by)
    VALUES (${world.tenantId}, ${profileId}, now(), 'asked by the person',
            ${world.owner.tenantUserId})
  `;
}

async function applyRestriction(profileId: string): Promise<void> {
  await admin()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = ${world.owner.tenantUserId},
        decided_at = now(), decision_reason = 'as asked by the person'
    WHERE tenant_id = ${world.tenantId} AND profile_id = ${profileId}
  `;
}

async function stopEverything(): Promise<void> {
  await admin()`
    UPDATE awcms_newsletter_subscribers
    SET status = 'unsubscribed', unsubscribed_at = now()
    WHERE id = ${ids.leaver}
  `;
  await admin()`
    UPDATE awcms_newsletter_subscribers
    SET status = 'suppressed', suppressed_at = now(),
        suppression_reason = 'complaint'
    WHERE id = ${ids.blocked}
  `;
  await admin()`
    DELETE FROM awcms_newsletter_subscribers WHERE id = ${ids.removed}
  `;
  await admin()`
    UPDATE awcms_whatsapp_consents
    SET status = 'withdrawn', withdrawn_at = now(),
        business_scopes = '[]'::jsonb,
        unscoped_granted = CASE WHEN unscoped_granted IS NULL THEN NULL
                                ELSE false END
    WHERE id = ${ids.consent}
  `;
  await applyRestriction(ids.asked);
  await requestRestriction(ids.late);
  await applyRestriction(ids.late);
}

/** What the restored copy still sends and processes. */
async function state(): Promise<Record<string, unknown>> {
  const subscriber = async (id: string) => {
    const [row] = (await live`
      SELECT status FROM awcms_newsletter_subscribers WHERE id = ${id}
    `) as { status: string }[];

    return row!.status;
  };
  const restriction = async (profileId: string) => {
    const [row] = (await live`
      SELECT status FROM awcms_processing_restrictions
      WHERE profile_id = ${profileId}
    `) as { status: string }[];

    return row?.status ?? null;
  };
  const [consent] = (await live`
    SELECT status FROM awcms_whatsapp_consents WHERE id = ${ids.consent}
  `) as { status: string }[];

  return {
    leaver: await subscriber(ids.leaver),
    blocked: await subscriber(ids.blocked),
    removed: await subscriber(ids.removed),
    stays: await subscriber(ids.stays),
    consent: consent!.status,
    asked: await restriction(ids.asked),
    late: await restriction(ids.late)
  };
}

const RESTORED = {
  leaver: "active",
  blocked: "active",
  removed: "active",
  stays: "active",
  consent: "granted",
  asked: "requested",
  late: null
};

const STOPPED = {
  leaver: "unsubscribed",
  blocked: "suppressed",
  removed: "unsubscribed",
  stays: "active",
  consent: "withdrawn",
  asked: "applied",
  late: "applied"
};

suite("erasures:replay repeats opt-outs and restrictions (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("stops-2437");
    directory = mkdtempSync(path.join(tmpdir(), "stops-"));

    ids.leaver = await seedSubscriber("leaver");
    ids.blocked = await seedSubscriber("blocked");
    ids.removed = await seedSubscriber("removed");
    ids.stays = await seedSubscriber("stays");
    const [consent] = (await admin()`
      INSERT INTO awcms_whatsapp_consents
        (tenant_id, recipient_hash, recipient_masked, status, source)
      VALUES (${world.tenantId}, ${`k1:${"a".repeat(64)}`}, '****0000',
              'granted', 'admin')
      RETURNING id
    `) as { id: string }[];
    ids.consent = consent!.id;
    ids.asked = await seedProfile("asked");
    ids.late = await seedProfile("late");
    await requestRestriction(ids.asked);

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);
    await stopEverything();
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

  test("the restored database sends and processes again", async () => {
    expect(await state()).toEqual(RESTORED);
  });

  test("a dry run counts and changes nothing", async () => {
    const run = replay();

    expect(run.output).toContain("newsletter_unsubscribed: would_stop=2");
    expect(run.output).toContain("newsletter_suppressed: would_stop=1");
    expect(run.output).toContain("whatsapp_consent_withdrawn: would_stop=1");
    expect(run.output).toContain(
      "processing_restriction_applied: would_stop=2"
    );
    expect(run.exitCode).toBe(0);
    expect(await state()).toEqual(RESTORED);
  }, 60_000);

  test("apply stops everything again, and a second run changes nothing", async () => {
    const first = replay("--apply");

    expect(first.output).toContain("newsletter_unsubscribed: stopped=2");
    expect(first.output).toContain(
      "processing_restriction_requested: stopped=1 already=1"
    );
    expect(first.output).toContain("processing_restriction_applied: stopped=2");
    expect(first.output).toContain("open: 0");
    expect(first.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);

    const second = replay("--apply");

    expect(second.output).toContain("newsletter_unsubscribed: already=2");
    expect(second.output).toContain(
      "processing_restriction_applied: already=2"
    );
    expect(second.output).not.toContain("stopped=");
    expect(second.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);
  }, 120_000);
});
