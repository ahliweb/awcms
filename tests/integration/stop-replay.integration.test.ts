/**
 * Issue #2437, ADR-0210: an opt-out or a processing restriction recorded after a
 * backup is in force again once the backup is restored and `erasures:replay` has
 * run. A backup is taken, people stop, the list is exported, the backup is
 * restored into a copy and the command runs against that copy as `awcms_app`.
 * `sql/1581` and a stop whose entry cannot be written are checked on the source.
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
  emptied: "",
  overridden: "",
  stays: "",
  consent: "",
  asked: "",
  late: "",
  narrow: "",
  merged: "",
  target: ""
};
const HASH = `k1:${"b".repeat(64)}`;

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
        BACKUP_ALLOW_PLAINTEXT: "1",
        // Invented: a repeated removal of a suppressed address is keyed with it.
        EMAIL_RECIPIENT_HASH_KEYS: `k1:${randomBytes(32).toString("base64")}`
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

async function applyRestriction(
  profileId: string,
  continues: Record<string, string> = {}
): Promise<void> {
  await admin()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = ${world.owner.tenantUserId},
        decided_at = now(), decision_reason = 'as asked by the person',
        continues = ${continues}::jsonb
    WHERE tenant_id = ${world.tenantId} AND profile_id = ${profileId}
      AND status = 'requested'
  `;
}

async function liftRestriction(profileId: string): Promise<void> {
  await admin()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = ${world.owner.tenantUserId},
        lifted_at = now(), lift_cause = 'person_ended',
        lift_reason = 'ended by the person'
    WHERE tenant_id = ${world.tenantId} AND profile_id = ${profileId}
      AND status = 'applied'
  `;
}

async function suppress(sql: Bun.SQL, id: string): Promise<void> {
  await sql`
    UPDATE awcms_newsletter_subscribers
    SET status = 'suppressed', suppressed_at = now(),
        suppression_reason = 'complaint'
    WHERE id = ${id}
  `;
}

async function unsubscribe(sql: Bun.SQL, id: string): Promise<void> {
  await sql`
    UPDATE awcms_newsletter_subscribers
    SET status = 'unsubscribed', unsubscribed_at = now()
    WHERE id = ${id}
  `;
}

async function withdraw(id: string): Promise<void> {
  await admin()`
    UPDATE awcms_whatsapp_consents
    SET status = 'withdrawn', withdrawn_at = now(),
        business_scopes = '[]'::jsonb,
        unscoped_granted = CASE WHEN unscoped_granted IS NULL THEN NULL
                                ELSE false END
    WHERE id = ${id}
  `;
}

async function stopEverything(): Promise<void> {
  await unsubscribe(admin(), ids.leaver);
  await unsubscribe(admin(), ids.overridden);
  await suppress(admin(), ids.blocked);
  await admin()`
    DELETE FROM awcms_newsletter_subscribers WHERE id = ${ids.removed}
  `;
  // A suppressed address is removed by emptying its row.
  await admin()`
    UPDATE awcms_newsletter_subscribers
    SET email = NULL, email_normalized = NULL, email_hash = ${HASH},
        source = 'removed', suppression_reason = 'removed', locale = NULL,
        confirmation_token_hash = NULL, consent_ip_hash = NULL
    WHERE id = ${ids.emptied}
  `;
  await withdraw(ids.consent);
  await applyRestriction(ids.asked);
  await requestRestriction(ids.late);
  await applyRestriction(ids.late);
  // Lifted and asked for again, this time for everything.
  await liftRestriction(ids.narrow);
  await requestRestriction(ids.narrow);
  await applyRestriction(ids.narrow);
  await requestRestriction(ids.merged);
}

/** What the restored copy still sends and processes. */
async function state(): Promise<Record<string, unknown>> {
  const subscriber = async (id: string) => {
    const [row] = (await live`
      SELECT status, email IS NULL AS emptied
      FROM awcms_newsletter_subscribers WHERE id = ${id}
    `) as { status: string; emptied: boolean }[];

    if (!row) return "gone";
    return row.emptied ? "emptied" : row.status;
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
    emptied: await subscriber(ids.emptied),
    overridden: await subscriber(ids.overridden),
    stays: await subscriber(ids.stays),
    consent: consent!.status,
    asked: await restriction(ids.asked),
    late: await restriction(ids.late),
    narrow: await restriction(ids.narrow),
    merged: await restriction(ids.merged)
  };
}

async function unsubscribedAt(
  sql: Bun.SQL,
  id: string
): Promise<string | undefined> {
  const [row] = (await sql`
    SELECT unsubscribed_at::text AS at
    FROM awcms_newsletter_subscribers WHERE id = ${id}
  `) as { at: string }[];

  return row?.at;
}

/** The stops the ledger lists for one tenant, as `kind target`. */
async function listedStops(tenantId: string): Promise<string[]> {
  const rows = (await admin()`
    SELECT kind || ' ' || target_id::text AS stop FROM awcms_executed_erasures
    WHERE tenant_id = ${tenantId}
      AND (kind LIKE 'newsletter%' OR kind LIKE 'whatsapp_consent%'
           OR kind LIKE 'processing%')
    ORDER BY 1
  `) as { stop: string }[];

  return rows.map((row) => row.stop);
}

/** A legal hold on the subscribers of the copy; the result releases it. */
async function holdSubscribers(): Promise<() => Promise<void>> {
  const [hold] = (await live`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason,
       authority_reference, requested_by)
    VALUES (${world.tenantId}, 'newsletter.subscribers', 'invented',
            'invented hold', 'TEST-1', ${world.owner.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  return async () => {
    await live`
      UPDATE awcms_data_lifecycle_legal_holds
      SET status = 'released', released_by = ${world.owner.tenantUserId},
          released_at = now(), release_reason = 'invented release'
      WHERE id = ${hold!.id}
    `;
  };
}

const RESTORED = {
  leaver: "active",
  blocked: "active",
  removed: "active",
  emptied: "suppressed",
  // Set in the copy: a suppression the restored database already holds.
  overridden: "suppressed",
  stays: "active",
  consent: "granted",
  asked: "requested",
  late: null,
  narrow: "applied",
  merged: null
};

const STOPPED = {
  ...RESTORED,
  leaver: "unsubscribed",
  blocked: "suppressed",
  removed: "gone",
  emptied: "emptied",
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
    ids.emptied = await seedSubscriber("emptied");
    ids.overridden = await seedSubscriber("overridden");
    ids.stays = await seedSubscriber("stays");
    await suppress(admin(), ids.emptied);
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
    ids.narrow = await seedProfile("narrow");
    ids.merged = await seedProfile("merged");
    ids.target = await seedProfile("target");
    await requestRestriction(ids.asked);
    await requestRestriction(ids.narrow);
    await applyRestriction(ids.narrow, { commission: "contract" });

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
    // The restored database holds things the list does not know about.
    await suppress(live, ids.overridden);
    await live`
      UPDATE awcms_profiles SET merged_into_profile_id = ${ids.target}
      WHERE id = ${ids.merged}
    `;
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

  test("a dry run under a legal hold changes nothing", async () => {
    const release = await holdSubscribers();
    const run = replay();

    expect(run.output).toContain("newsletter_removed: held=1 held_withdrawn=1");
    expect(run.exitCode).toBe(2);
    expect(await state()).toEqual(RESTORED);
    await release();
  }, 60_000);

  test("a dry run counts and changes nothing", async () => {
    const run = replay();

    expect(run.output).toContain(
      "newsletter_unsubscribed: would_stop=1 already=1"
    );
    expect(run.output).toContain(
      "newsletter_suppressed: would_stop=1 already=1"
    );
    expect(run.output).toContain("newsletter_removed: would_erase=2");
    expect(run.output).toContain("whatsapp_consent_withdrawn: would_stop=1");
    expect(run.output).toContain(
      "processing_restriction_applied: would_stop=2 already=1 manual=1"
    );
    expect(run.exitCode).toBe(2);
    expect(await state()).toEqual(RESTORED);
  }, 60_000);

  test("apply stops everything again, and a second run changes nothing", async () => {
    // A hold keeps the rows. It does not keep the mail going.
    const release = await holdSubscribers();
    const held = replay("--apply");

    expect(held.output).toContain(
      "newsletter_removed: held=1 held_withdrawn=1"
    );
    expect(held.exitCode).toBe(2);
    expect(await state()).toEqual({
      ...STOPPED,
      removed: "unsubscribed",
      emptied: "suppressed"
    });
    expect(held.output).toContain(
      "newsletter_unsubscribed: stopped=1 already=1"
    );
    // A newer request does not vanish behind an older, narrower restriction,
    // and a merged profile is for a person to decide.
    expect(held.output).toContain(
      "processing_restriction_requested: stopped=1 already=2 manual=2"
    );
    expect(held.output).toContain(
      "processing_restriction_applied: stopped=2 already=1 manual=1"
    );
    expect(held.output).toContain("open: 5");

    await release();

    const first = replay("--apply");

    // The hold is over: both removals are done now.
    expect(first.output).toContain("newsletter_removed: erased=2");
    expect(first.output).toContain("open: 3");
    expect(first.exitCode).toBe(2);
    expect(await state()).toEqual(STOPPED);
    // The retention of the row counts from the first stop.
    expect(await unsubscribedAt(live, ids.leaver)).toBe(
      await unsubscribedAt(admin(), ids.leaver)
    );

    // Taken back after the replay: a second run leaves it.
    await live`
      UPDATE awcms_whatsapp_consents
      SET status = 'granted', withdrawn_at = NULL
      WHERE id = ${ids.consent}
    `;
    await live`
      UPDATE awcms_newsletter_subscribers
      SET status = 'active', unsubscribed_at = NULL
      WHERE id = ${ids.leaver}
    `;

    const second = replay("--apply");

    expect(second.output).toContain("newsletter_unsubscribed: already=2");
    expect(second.output).toContain("newsletter_removed: already=2");
    expect(second.output).not.toContain("stopped=");
    expect(second.output).not.toContain("erased=");
    expect(await state()).toEqual({
      ...STOPPED,
      leaver: "active",
      consent: "granted"
    });
  }, 120_000);

  test("sql/1581 lists what is stopped now, per tenant, and once", async () => {
    const [other] = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('stops-2437-other', 'Invented Other') RETURNING id
    `) as { id: string }[];
    const tenantId = other!.id;
    const subscriber = async (name: string) => {
      const email = `${name}@example.test`;
      const [row] = (await admin()`
        INSERT INTO awcms_newsletter_subscribers
          (tenant_id, email, email_normalized, status, confirmed_at, consent_at,
           unsubscribe_token_hash)
        VALUES (${tenantId}, ${email}, ${email}, 'active', now(), now(),
                ${`token-other-${name}`})
        RETURNING id
      `) as { id: string }[];

      return row!.id;
    };
    const gone = await subscriber("gone");
    const back = await subscriber("back");
    const old = await subscriber("old");
    const deleted = crypto.randomUUID();
    const removal = async (id: string, statusBefore: string) => {
      await admin()`
        INSERT INTO awcms_audit_events
          (tenant_id, module_key, action, resource_type, resource_id, message,
           attributes)
        VALUES (${tenantId}, 'newsletter', 'newsletter.subscriber.removed',
                'subscriber', ${id}, 'Newsletter subscriber removed.',
                ${{ statusBefore }}::jsonb)
      `;
    };

    await unsubscribe(admin(), gone);
    // Taken back.
    await unsubscribe(admin(), back);
    await admin()`
      UPDATE awcms_newsletter_subscribers
      SET status = 'active', unsubscribed_at = NULL WHERE id = ${back}
    `;
    // Older than any backup that is left.
    await admin()`
      UPDATE awcms_newsletter_subscribers
      SET status = 'unsubscribed', unsubscribed_at = now() - interval '500 days'
      WHERE id = ${old}
    `;
    // Removed before the triggers of sql/1580: only the audit log knows. A
    // suppressed one is read from its emptied row instead.
    await removal(deleted, "active");
    await removal(crypto.randomUUID(), "suppressed");

    await admin()`
      DELETE FROM awcms_executed_erasures
      WHERE kind LIKE 'newsletter%' OR kind LIKE 'whatsapp_consent%'
         OR kind LIKE 'processing%'
    `;

    const backfill = readFileSync(
      path.join(ROOT, "sql", "1581_awcms_executed_erasures_stops_backfill.sql"),
      "utf8"
    );

    await admin().unsafe(backfill);
    const first = await listedStops(world.tenantId);
    await admin().unsafe(backfill);

    expect(await listedStops(world.tenantId)).toEqual(first);
    expect(await listedStops(tenantId)).toEqual(
      [
        `newsletter_removed ${deleted}`,
        `newsletter_unsubscribed ${gone}`
      ].sort()
    );
    expect(first).toContain(`newsletter_removed ${ids.emptied}`);
    // One request is open on this profile, the lifted one is not listed.
    expect(first.filter((stop) => stop.endsWith(ids.narrow)).sort()).toEqual([
      `processing_restriction_applied ${ids.narrow}`,
      `processing_restriction_requested ${ids.narrow}`
    ]);
  });

  test("a stop whose entry cannot be written does not happen", async () => {
    await admin()`
      REVOKE INSERT ON awcms_executed_erasures FROM awcms_erasure_recorder
    `;

    try {
      await expect(unsubscribe(admin(), ids.stays)).rejects.toThrow(
        "permission denied"
      );
    } finally {
      await admin()`
        GRANT INSERT ON awcms_executed_erasures TO awcms_erasure_recorder
      `;
    }

    const [row] = (await admin()`
      SELECT status FROM awcms_newsletter_subscribers WHERE id = ${ids.stays}
    `) as { status: string }[];

    expect(row!.status).toBe("active");
  });
});
