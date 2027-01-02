/**
 * Issue #2437, ADR-0210 section 9: a push subscription that ended, a stopped CRM
 * follow-up and a revoked Telegram bot endpoint recorded after a backup are in
 * force again once the backup is restored and `erasures:replay` has run.
 * `sql/2201` is checked on the source.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseErasureList } from "../../src/lib/retention/erasure-list";
import { replayFollowUpStop } from "../../src/modules/crm-follow-up/application/follow-up-stop-replay";
import { recordStopSignal } from "../../src/modules/crm-follow-up/application/task-engine";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { replayPushSubscriptionRemoval } from "../../src/modules/push-delivery/application/subscription-directory";
import { replayBotEndpointRevocation } from "../../src/modules/telegram-engagement/application/bot-directory";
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
const LIVE = "delivery_stop_replay_2437";
const CIPHER = "v2:k1:aaaa:bbbb:cccc";
const ENDPOINT = "https://push.example/invented-device";
const BACKFILL = "2201_awcms_executed_erasures_push_crm_bot_backfill.sql";
const fx = createCrmFixture("dl-stops-2437");
const { admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
const ids = {
  removed: "",
  moved: "",
  stays: "",
  stopped: "",
  replied: "",
  quiet: "",
  stoppedTask: "",
  repliedTask: "",
  endpoint: ""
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
      `--actor=dl-stops-2437:${world.owner.tenantUserId}`,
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

async function seedSubscription(
  tenantUserId: string,
  endpoint: string
): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_push_subscriptions
      (tenant_id, tenant_user_id, transport, endpoint, endpoint_hash,
       endpoint_masked)
    VALUES (${world.tenantId}, ${tenantUserId}, 'fcm', ${endpoint},
            ${`invented-${endpoint}`}, 'push-0000')
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function seedStaffTask(leadId: string): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_crm_follow_up_tasks
      (tenant_id, lead_id, source, title, assignee_mode,
       assignee_tenant_user_id, created_by, due_at)
    VALUES (${world.tenantId}, ${leadId}, 'staff', 'Invented call',
            'fixed_user', ${world.owner.tenantUserId},
            ${world.owner.tenantUserId}, now() + interval '1 day')
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function stop(
  leadId: string,
  kind: "manual" | "reply_received"
): Promise<void> {
  await admin().begin(async (tx) => {
    await recordStopSignal(tx, world.tenantId, {
      leadId,
      kind,
      source: "staff",
      sourceEventId: null,
      recordedBy: world.owner.tenantUserId,
      occurredAt: new Date()
    });
  });
}

async function seedEndpoint(): Promise<string> {
  const [account] = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode)
    VALUES (${world.tenantId}, 'telegram', 'bot', 'bot-dl-stops-2437',
            'Invented bot', 'bot_token')
    RETURNING id
  `) as { id: string }[];
  const [secret] = (await admin()`
    INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
    VALUES (${world.tenantId}, 'webhook_signing_secret', ${CIPHER}, 'k1')
    RETURNING id
  `) as { id: string }[];
  const [endpoint] = (await admin()`
    INSERT INTO awcms_telegram_engagement_endpoints
      (tenant_id, account_id, secret_id, callback_hash)
    VALUES (${world.tenantId}, ${account!.id}, ${secret!.id},
            ${`sha256:${"a".repeat(64)}`})
    RETURNING id
  `) as { id: string }[];

  return endpoint!.id;
}

/** What the restored copy would still send or accept. */
async function state(): Promise<Record<string, string>> {
  const subscription = async (id: string) => {
    const [row] = (await live`
      SELECT status, endpoint LIKE 'https:%' AS kept
      FROM awcms_push_subscriptions WHERE id = ${id}
    `) as { status: string; kept: boolean }[];

    return `${row!.status}${row!.kept ? " endpoint" : ""}`;
  };
  const task = async (id: string) => {
    const [row] = (await live`
      SELECT status FROM awcms_crm_follow_up_tasks WHERE id = ${id}
    `) as { status: string }[];

    return row!.status;
  };
  const [endpoint] = (await live`
    SELECT state, secret_id IS NULL AS erased
    FROM awcms_telegram_engagement_endpoints WHERE id = ${ids.endpoint}
  `) as { state: string; erased: boolean }[];

  return {
    removed: await subscription(ids.removed),
    moved: await subscription(ids.moved),
    stays: await subscription(ids.stays),
    stoppedTask: await task(ids.stoppedTask),
    // A reply leaves a task that staff made.
    repliedTask: await task(ids.repliedTask),
    endpoint: `${endpoint!.state}${endpoint!.erased ? " erased" : ""}`
  };
}

const RESTORED = {
  removed: "active endpoint",
  moved: "active endpoint",
  stays: "active endpoint",
  stoppedTask: "open",
  repliedTask: "open",
  endpoint: "pending"
};

const STOPPED = {
  ...RESTORED,
  removed: "disabled",
  moved: "disabled",
  stoppedTask: "cancelled",
  endpoint: "revoked erased"
};

async function entries(): Promise<string[]> {
  const rows = (await admin()`
    SELECT kind || ' ' || target_id::text AS entry
    FROM awcms_executed_erasures
    WHERE tenant_id = ${world.tenantId}
      AND (kind LIKE 'push%' OR kind LIKE 'crm_follow_up%'
           OR kind = 'telegram_bot_endpoint_revoked')
    ORDER BY 1
  `) as { entry: string }[];

  return rows.map((row) => row.entry);
}

const expected = () =>
  [
    `crm_follow_up_reply_stopped ${ids.replied}`,
    `crm_follow_up_stopped ${ids.stopped}`,
    `push_subscription_removed ${ids.moved}`,
    `push_subscription_removed ${ids.removed}`,
    `telegram_bot_endpoint_revoked ${ids.endpoint}`
  ].sort();

suite("erasures:replay repeats delivery stops (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("dl-stops-2437");
    directory = mkdtempSync(path.join(tmpdir(), "dl-stops-"));

    const lead = async (name: string) =>
      (
        await fx.lead(
          world.owner.token,
          world.pipe.wide,
          name,
          `${name}@example.com`
        )
      ).id as string;

    ids.stopped = await lead("invented-stopped");
    ids.replied = await lead("invented-replied");
    ids.quiet = await lead("invented-quiet");
    ids.stoppedTask = await seedStaffTask(ids.stopped);
    ids.repliedTask = await seedStaffTask(ids.replied);
    ids.removed = await seedSubscription(world.owner.tenantUserId, ENDPOINT);
    ids.moved = await seedSubscription(
      world.owner.tenantUserId,
      `${ENDPOINT}-2`
    );
    ids.stays = await seedSubscription(
      world.owner.tenantUserId,
      `${ENDPOINT}-3`
    );
    ids.endpoint = await seedEndpoint();

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);

    await admin()`
      UPDATE awcms_push_subscriptions SET status = 'disabled'
      WHERE id = ${ids.removed}
    `;
    await admin()`
      UPDATE awcms_push_subscriptions
      SET tenant_user_id = ${world.wide.tenantUserId}
      WHERE id = ${ids.moved}
    `;
    await stop(ids.stopped, "manual");
    await stop(ids.replied, "reply_received");
    // A reply before the lead has a task of a rule stops nothing: not listed.
    await admin()`
      INSERT INTO awcms_crm_follow_up_stop_signals
        (tenant_id, lead_id, kind, source, source_event_id,
         source_event_sequence, occurred_at)
      VALUES (${world.tenantId}, ${ids.quiet}, 'reply_received',
              'inbound_event', ${crypto.randomUUID()}, 1, now())
    `;
    await admin()`
      UPDATE awcms_telegram_engagement_endpoints
      SET state = 'revoked', secret_id = NULL, revoked_at = now()
      WHERE id = ${ids.endpoint}
    `;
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

  test("the list names records, never an endpoint or a secret", () => {
    const text = readFileSync(file(/\.erasures\.jsonl$/), "utf8");
    const listed = parseErasureList(text)
      .entries.map((entry) => `${entry.kind} ${entry.id}`)
      .filter((line) => /^(push|crm_follow_up|telegram_bot)/.test(line));

    expect(listed.sort()).toEqual(expected());
    expect(text).not.toContain("push.example");
    expect(text).not.toContain(CIPHER);
    expect(text).not.toContain("sha256:");
  });

  test("a dry run changes nothing", async () => {
    const run = replay();

    expect(run.output).toContain("push_subscription_removed: would_stop=2");
    expect(run.output).toContain("crm_follow_up_stopped: would_stop=1");
    expect(run.output).toContain("crm_follow_up_reply_stopped: would_stop=1");
    expect(run.output).toContain("telegram_bot_endpoint_revoked: would_stop=1");
    expect(run.exitCode).toBe(0);
    expect(await state()).toEqual(RESTORED);
  }, 60_000);

  test("the replay of one tenant cannot reach a record of another", async () => {
    const [other] = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('dl-stops-2437-other', 'Invented Other') RETURNING id
    `) as { id: string }[];
    const app = new Bun.SQL(appRoleUrlForDatabase(LIVE), { max: 1 });
    const actor = world.owner.tenantUserId;

    try {
      await app.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${other!.id}, true)`;

        expect(
          await replayPushSubscriptionRemoval(tx, other!.id, ids.removed)
        ).toBe("missing");
        expect(
          await replayFollowUpStop(
            tx,
            other!.id,
            actor,
            ids.stopped,
            "manual",
            {
              occurredAt: new Date(),
              leads: createCrmLeadPortAdapter()
            }
          )
        ).toBe("missing");
        expect(
          await replayBotEndpointRevocation(tx, other!.id, actor, ids.endpoint)
        ).toBe("missing");
      });
    } finally {
      await app.end();
    }
    expect(await state()).toEqual(RESTORED);
  });

  test("apply stops them again, and a second run changes nothing", async () => {
    const first = replay("--apply");

    expect(first.output).toContain("push_subscription_removed: stopped=2");
    expect(first.output).toContain("crm_follow_up_stopped: stopped=1");
    expect(first.output).toContain("crm_follow_up_reply_stopped: stopped=1");
    expect(first.output).toContain("telegram_bot_endpoint_revoked: stopped=1");
    expect(first.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);

    const second = replay("--apply");

    expect(second.output).toContain("push_subscription_removed: already=2");
    expect(second.output).not.toContain("stopped=");
    expect(second.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);
  }, 120_000);

  test("sql/2201 lists what is stopped now and adds no row twice", async () => {
    const sql = readFileSync(path.join(ROOT, "sql", BACKFILL), "utf8");

    expect(await entries()).toEqual(expected());
    await admin().unsafe(
      `DELETE FROM awcms_executed_erasures
       WHERE tenant_id = '${world.tenantId}'`
    );
    await admin().unsafe(sql);

    const listed = await entries();

    // The move was made without its audit event, so only that one is unknown.
    expect(listed).toEqual(
      expected().filter((line) => !line.endsWith(ids.moved))
    );

    await admin().unsafe(sql);
    expect(await entries()).toEqual(listed);
  });
});
