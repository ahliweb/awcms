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
import { sweepConsentWithdrawals } from "../../src/modules/crm-follow-up/application/consent-withdrawal-sweep";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { replayFollowUpStop } from "../../src/modules/crm-follow-up/application/follow-up-stop-replay";
import { recordStopSignal } from "../../src/modules/crm-follow-up/application/task-engine";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import {
  registerPushSubscription,
  replayPushSubscriptionRemoval
} from "../../src/modules/push-delivery/application/subscription-directory";
import { replayBotEndpointRevocation } from "../../src/modules/telegram-engagement/application/bot-directory";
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
const LIVE = "delivery_stop_replay_2437";
const CIPHER = "v2:k1:aaaa:bbbb:cccc";
const ENDPOINT = "https://push.example/invented-device";
const BACKFILL = "2201_awcms_executed_erasures_push_crm_bot_backfill.sql";
const RULE: RuleDefinition = {
  trigger: {
    kind: "lead_created",
    pipelineId: null,
    stageCategory: null,
    stageKey: null
  },
  taskTitle: "Invented rule call",
  dueAfterMinutes: 0,
  escalation: null,
  assignee: { mode: "lead_owner", tenantUserId: null },
  notify: { onAssign: false, onDue: false },
  maxOpenPerLead: 1,
  calendar: {
    timeZone: "UTC",
    workingDays: [1, 2, 3, 4, 5, 6, 7],
    workStartMinute: 0,
    workEndMinute: 1440,
    holidays: []
  }
};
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
  regone: "",
  eventReplied: "",
  eventRepliedTask: "",
  consented: "",
  account: "",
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

async function register(
  tenantUserId: string,
  endpoint: string
): Promise<string> {
  return admin().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;

    return (
      await registerPushSubscription(tx, world.tenantId, {
        tenantUserId,
        transport: "fcm",
        endpoint
      })
    ).id;
  });
}

async function setSubscription(
  id: string,
  status: "active" | "disabled"
): Promise<void> {
  await admin()`
    UPDATE awcms_push_subscriptions SET status = ${status} WHERE id = ${id}
  `;
}

/** A real rule: a restore checks the foreign keys of its tasks. */
async function seedRule(): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;

    const result = await createRule(
      tx,
      world.tenantId,
      world.owner.tenantUserId,
      { code: "invented-rule", name: "Invented rule", definition: RULE }
    );

    expect(result.outcome).toBe("created");
  });
}

async function seedRuleTask(sql: Bun.SQL, leadId: string): Promise<string> {
  const [row] = (await sql`
    INSERT INTO awcms_crm_follow_up_tasks
      (tenant_id, lead_id, source, rule_id, rule_revision_id,
       source_event_id, source_event_sequence, trigger_kind, title,
       assignee_mode, due_at)
    SELECT tenant_id, ${leadId}::uuid, 'rule', rule_id, id,
           ${crypto.randomUUID()}::uuid, 1, 'lead_created',
           'Invented rule call', 'lead_owner', now() + interval '1 day'
    FROM awcms_crm_follow_up_rule_revisions
    WHERE tenant_id = ${world.tenantId}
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

async function seedEndpoint(): Promise<{ account: string; id: string }> {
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

  return { account: account!.id, id: endpoint!.id };
}

/** What the restored copy would still send or accept. */
async function state(): Promise<Record<string, string>> {
  const subscription = async (id: string) => {
    const [row] = (await live`
      SELECT status, endpoint <> 'revoked-by-user' AS kept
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
    regone: await subscription(ids.regone),
    eventRepliedTask: await task(ids.eventRepliedTask),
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
  regone: "disabled endpoint",
  eventRepliedTask: "open",
  stoppedTask: "open",
  repliedTask: "open",
  endpoint: "pending"
};

const STOPPED = {
  ...RESTORED,
  removed: "disabled",
  moved: "disabled",
  regone: "disabled",
  eventRepliedTask: "cancelled",
  stoppedTask: "cancelled",
  endpoint: "revoked erased"
};

async function entries(): Promise<string[]> {
  const rows = (await admin()`
    SELECT DISTINCT kind || ' ' || target_id::text AS entry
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
    `crm_follow_up_reply_stopped ${ids.eventReplied}`,
    `crm_follow_up_stopped ${ids.stopped}`,
    `push_subscription_removed ${ids.moved}`,
    `push_subscription_removed ${ids.removed}`,
    `push_subscription_removed ${ids.regone}`,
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
    ids.eventReplied = await lead("invented-event-replied");
    ids.consented = await lead("invented-consented");
    await seedRule();
    ids.eventRepliedTask = await seedRuleTask(admin(), ids.eventReplied);
    ids.removed = await register(world.owner.tenantUserId, ENDPOINT);
    ids.moved = await register(world.owner.tenantUserId, `${ENDPOINT}-2`);
    ids.stays = await register(world.owner.tenantUserId, `${ENDPOINT}-3`);
    ids.regone = await register(world.owner.tenantUserId, `${ENDPOINT}-4`);
    // Reported gone before the backup: disabled there, with its address.
    await setSubscription(ids.regone, "disabled");
    const endpoint = await seedEndpoint();
    ids.endpoint = endpoint.id;
    ids.account = endpoint.account;

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);

    await setSubscription(ids.removed, "disabled");
    await register(world.wide.tenantUserId, `${ENDPOINT}-2`);
    // Back after the backup, and gone again.
    await setSubscription(ids.regone, "active");
    await setSubscription(ids.regone, "disabled");
    await stop(ids.stopped, "manual");
    await stop(ids.replied, "reply_received");
    // An event reply is listed only for a lead with a task of a rule: before
    // that it stops nothing.
    for (const leadId of [ids.quiet, ids.eventReplied]) {
      await admin()`
        INSERT INTO awcms_crm_follow_up_stop_signals
          (tenant_id, lead_id, kind, source, source_event_id,
           source_event_sequence, occurred_at)
        VALUES (${world.tenantId}, ${leadId}, 'reply_received',
                'inbound_event', ${crypto.randomUUID()}, 10, now())
      `;
    }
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

    // Twice for the device that was gone before the backup and again after it.
    expect([...new Set(listed)].sort()).toEqual(expected());
    expect(text).not.toContain("push.example");
    expect(text).not.toContain(CIPHER);
    expect(text).not.toContain("sha256:");
  });

  test("a dry run changes nothing", async () => {
    const run = replay();

    expect(run.output).toContain(
      "push_subscription_removed: would_stop=3 already=1"
    );
    expect(run.output).toContain("crm_follow_up_stopped: would_stop=1");
    expect(run.output).toContain("crm_follow_up_reply_stopped: would_stop=2");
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

    expect(first.output).toContain(
      "push_subscription_removed: stopped=3 already=1"
    );
    expect(first.output).toContain("crm_follow_up_stopped: stopped=1");
    expect(first.output).toContain("crm_follow_up_reply_stopped: stopped=2");
    expect(first.output).toContain("telegram_bot_endpoint_revoked: stopped=1");
    expect(first.exitCode).toBe(0);
    expect(await state()).toEqual(STOPPED);

    const second = replay("--apply");

    expect(second.output).toContain("push_subscription_removed: already=4");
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

    // The moved subscription is known from its audit event.
    expect(await entries()).toEqual(expected());

    const count = async () =>
      (
        (await admin()`
          SELECT count(*)::int AS n FROM awcms_executed_erasures
          WHERE tenant_id = ${world.tenantId}
        `) as { n: number }[]
      )[0]!.n;
    const before = await count();

    await admin().unsafe(sql);
    expect(await count()).toBe(before);
  });

  // The restored copy holds the contact and no consent fact: the opt-in and the
  // opt-out both came after the backup.
  test("a replayed opt-out without a consent fact still stops the follow-up", async () => {
    const task = await seedRuleTask(live, ids.consented);
    const contactId = crypto.randomUUID();
    const tenantId = world.tenantId;
    const actor = world.owner.tenantUserId;

    await live`
      INSERT INTO awcms_telegram_engagement_contacts
        (id, tenant_id, account_id, contact_hash, chat_ciphertext)
      VALUES (${contactId}, ${tenantId}, ${ids.account},
              ${`k1:${"7".repeat(64)}`}, ${CIPHER})
    `;
    await live.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_contact_link_evidence
          (tenant_id, lead_id, channel_account_id, contact_ref, method,
           provenance_ref, occurred_at, recorded_by)
        VALUES (${tenantId}, ${ids.consented}, ${ids.account}, ${contactId},
                'first_party_form', 'form:1', now(), ${actor})
      `;
    });

    const inTenant = <T>(work: (tx: Bun.TransactionSQL) => Promise<T>) =>
      live.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

        return work(tx);
      });

    expect(
      await inTenant((tx) =>
        replayTelegramConsentWithdrawal(
          tx,
          tenantId,
          actor,
          contactId,
          "marketing",
          { correlationId: "no-consent-fact", withdrawnAt: new Date() }
        )
      )
    ).toBe("stopped");
    await inTenant((tx) =>
      sweepConsentWithdrawals(tx, tenantId, {
        leadPort: createCrmLeadPortAdapter()
      })
    );

    const [row] = (await live`
      SELECT status FROM awcms_crm_follow_up_tasks WHERE id = ${task}
    `) as { status: string }[];

    expect(row!.status).toBe("cancelled");

    // That consent stop lapses with its opt-out, so it does not stand for a
    // reply stop of the list.
    expect(
      await inTenant((tx) =>
        replayFollowUpStop(
          tx,
          tenantId,
          actor,
          ids.consented,
          "reply_received",
          { occurredAt: new Date(), leads: createCrmLeadPortAdapter() }
        )
      )
    ).toBe("stopped");
  });
});
