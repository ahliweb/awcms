/**
 * The Telegram channel connector end to end against PostgreSQL (Issue #1157,
 * ADR-0157 section 6, ADR-0152 E3 and TG9): the dispatcher runs on a REAL login
 * as `awcms_social_dispatch` (sql/358, widened by sql/570), exactly as
 * `social-publishing:dispatch` does in production, with the real credential
 * adapter, the real Telegram adapter and a fake Bot API behind the adapter's
 * HTTP seam (no network). Covered:
 *
 *   * one tenant with 2 bots x 3 channels and another with 1: the rights
 *     verification connects each channel with ITS OWN bot's token, and every
 *     post goes to ITS OWN channel with that bot's token;
 *   * wrong admin rights (no post right, a member, a group, an unreachable or
 *     foreign chat, a rejected token, a numeric id Telegram resolves to another
 *     chat): the channel never becomes usable and nothing is enqueued for it;
 *   * rights lost after verification: nothing is posted, the account degrades,
 *     its sibling jobs are held, and a later verification reconnects it;
 *   * a revoked bot stops its channels; a duplicate scheduled send posts once;
 *     provider backoff, per-channel partial failure and a lost answer
 *     (needs_reconciliation) never replay a published sibling;
 *   * the token is in no row, no event, no audit line and no health row;
 *   * the role reads ONLY the bot token of a connected bot that authorises a
 *     live channel, and cannot widen its own writes; `security:readiness`
 *     fails when a Telegram control is widened (mutations).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import type { SsrfGuardResult } from "../../src/lib/auth/ssrf-guard";
import {
  resetDatabaseCircuitBreakerForTests,
  resetProviderCircuitBreakersForTests
} from "../../src/lib/database/circuit-breaker";
import { assertConnectedAsSocialDispatchRole } from "../../src/lib/database/social-publishing-dispatch-client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  enqueuePublication,
  type EnqueueInput
} from "../../src/modules/social-publishing/application/publication-enqueue";
import { dispatchSocialPublishQueue } from "../../src/modules/social-publishing/application/social-publish-dispatch";
import { verifyTelegramChannels } from "../../src/modules/social-publishing/application/telegram-channel-verification";
import type { SocialPublishHttp } from "../../src/modules/social-publishing/domain/social-publish-adapter";
import { buildContentSnapshot } from "../../src/modules/social-publishing/domain/social-publish-content";
import { createSocialAdapterRegistry } from "../../src/modules/social-publishing/infrastructure/social-adapter-registry";
import { createTelegramChannelAdapter } from "../../src/modules/social-publishing/infrastructure/telegram-channel-adapter";
import {
  checkWorkerSetupRoleGrants,
  probeSocialDispatchSecretVisibility,
  probeSocialDispatchWriteBoundary,
  probeSocialTelegramChannelCheck
} from "../../scripts/security-readiness";
import { PUBLICATION_SOURCE_CHECKS } from "../../scripts/social-publishing-dispatch";

const TENANT_A = "a1157000-0000-4000-8000-00000000000a";
const TENANT_B = "a1157000-0000-4000-8000-00000000000b";
const ROLE = "awcms_social_dispatch";
const ROLE_PASSWORD = "t1157-fixture-password";
// Issue #1147: sql/775 re-created the four write policies and the secret policy
// (now also admitting Instagram); the CURRENT definition is what a mutation is
// restored to.
const SQL_FILE = "sql/775_awcms_social_dispatch_instagram.sql";
/** The secret policy was re-created by sql/1110 (Issue #2358). */
const SECRET_POLICY_FILE = "sql/1110_awcms_channel_connection_purpose.sql";
// Issue #1712: sql/661 re-created the secret policy and the verification
// function (now requiring the bot's "may publish" marker); the CURRENT
// definition of each is what a mutation is restored to.
const AUTHORIZATION_SQL_FILE =
  "sql/661_awcms_social_dispatch_require_bot_publish_authorization.sql";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(19)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);
const ENV = {
  SOCIAL_PUBLISHING_ENABLED: "true",
  SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true",
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const publishers = createChannelAccountPortAdapter({ env: ENV });
const credentials = createChannelSenderCredentialAdapter({ store, env: ENV });
const registry = createSocialAdapterRegistry([createTelegramChannelAdapter()]);

const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const at = (minutes: number) => {
  const instant = new Date(Date.now() + minutes * 60_000 + 1000);

  return () => instant;
};

let dispatchSql: Bun.SQL | undefined;

function roleSql(): Bun.SQL {
  if (!dispatchSql) throw new Error("the dispatch role login is not open");

  return dispatchSql;
}

// ---------------------------------------------------------------------------
// The fake Bot API, behind the adapter's HTTP seam.
// ---------------------------------------------------------------------------

type BotCall = {
  method: string;
  token: string;
  chat: string;
  body: Record<string, unknown>;
};

/** What Telegram "knows": which chats exist and what each bot is in them. */
const chats = new Map<string, { type: string; id: number }>();
const members = new Map<string, Record<string, unknown>>();
const revokedTokens = new Set<string>();
const botCalls: BotCall[] = [];
let outage = false;
let sendAnswer: ((call: BotCall, n: number) => Response | "lost") | null = null;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const ADMIN = { status: "administrator", can_post_messages: true };

const botHttp: SocialPublishHttp = async (url, init) => {
  const match = url.match(
    /^https:\/\/api\.telegram\.org\/bot([0-9]+):([A-Za-z0-9_-]+)\/([A-Za-z]+)$/
  );

  if (!match) throw new Error(`unexpected Bot API URL ${url}`);

  const token = `${match[1]}:${match[2]}`;
  const body = JSON.parse(
    typeof init?.body === "string" ? init.body : "{}"
  ) as Record<string, unknown>;
  const call: BotCall = {
    method: match[3]!,
    token,
    chat: String(body.chat_id ?? ""),
    body
  };

  botCalls.push(call);

  if (outage) return { ok: false, reason: "request_failed" } as SsrfGuardResult;

  if (revokedTokens.has(token)) {
    return {
      ok: true,
      response: reply(401, {
        ok: false,
        error_code: 401,
        description: "Unauthorized"
      })
    };
  }

  const chat = chats.get(call.chat);
  const botId = match[1]!;
  const member = members.get(`${botId}:${call.chat}`);

  if (call.method === "getChat") {
    return {
      ok: true,
      response: chat
        ? reply(200, { ok: true, result: chat })
        : reply(400, {
            ok: false,
            error_code: 400,
            description: "Bad Request: chat not found"
          })
    };
  }

  if (!chat || !member) {
    return {
      ok: true,
      response: reply(chat ? 403 : 400, {
        ok: false,
        error_code: chat ? 403 : 400,
        description: chat
          ? "Forbidden: bot is not a member of the channel chat"
          : "Bad Request: chat not found"
      })
    };
  }

  if (call.method === "getChatMember") {
    return { ok: true, response: reply(200, { ok: true, result: member }) };
  }

  const sends = botCalls.filter(
    (entry) => entry.method === "sendMessage" || entry.method === "sendPhoto"
  ).length;
  const scripted = sendAnswer?.(call, sends);

  if (scripted === "lost") {
    return { ok: false, reason: "request_failed" } as SsrfGuardResult;
  }

  if (scripted) return { ok: true, response: scripted };

  return {
    ok: true,
    response: reply(200, { ok: true, result: { message_id: 500 + sends } })
  };
};

class Undone extends Error {}

/**
 * Runs `run` as the dispatcher's real login inside a tenant transaction and a
 * savepoint that is always undone: `"allowed"` when it succeeded, else the
 * SQLSTATE of the refusal.
 */
function attemptAsRole(
  tenantId: string,
  run: (tx: Bun.SQL) => Promise<unknown>
): Promise<string> {
  return roleSql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

    try {
      await tx.savepoint(async (savepoint) => {
        await run(savepoint);
        throw new Undone();
      });
    } catch (error) {
      if (error instanceof Undone) return "allowed";

      return (error as { errno?: string }).errno ?? "error";
    }

    return "allowed";
  }) as Promise<string>;
}

const posts = () =>
  botCalls.filter(
    (call) => call.method === "sendMessage" || call.method === "sendPhoto"
  );

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let botSeq = 7_100_000_000;
let chatSeq = 1_001_000_000_000;

type Bot = { id: string; botId: string; token: string; secretId: string };
type Channel = { id: string; chatId: string; bot: Bot };

async function seedBot(
  tenantId: string,
  // Issue #1712: a bot lends its token to a channel only after a person
  // authorised it to publish (default: authorised, so each test isolates its
  // own condition; the marker's own tests pass `authorized: false`).
  seed: { status?: string; authorized?: boolean } = {}
): Promise<Bot> {
  const botId = String((botSeq += 1));
  const token = `${botId}:AAH${tenantId.slice(-1)}${botId}-fixture-secret-0123456789`;
  const secret = await inTenant(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "bot_token",
      plaintext: token,
      createdBy: null
    })
  );
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, secret_id, publish_authorized, publish_authorized_at)
    VALUES (${tenantId}, 'telegram', 'bot', ${botId}, ${`bot ${botId}`},
            'bot_token', ${seed.status ?? "connected"}, ${secret.secretId},
            ${seed.authorized ?? true},
            ${(seed.authorized ?? true) ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, botId, token, secretId: secret.secretId };
}

async function seedChannel(
  tenantId: string,
  bot: Bot,
  seed: {
    status?: string;
    chat?: { type: string } | null;
    member?: Record<string, unknown> | null;
    username?: string;
  } = {}
): Promise<Channel> {
  const numeric = `-100${(chatSeq += 1)}`;
  const chatId = seed.username ?? numeric;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, parent_account_id, updated_at)
    VALUES (${tenantId}, 'telegram', 'channel', ${chatId}, ${`channel ${chatId}`},
            'bot_token', ${seed.status ?? "pending"}, ${bot.id},
            now() - interval '5 minutes')
    RETURNING id
  `) as { id: string }[];

  // `chat === null` leaves the chat unknown to Telegram (a foreign or deleted id).
  if (seed.chat !== null) {
    chats.set(chatId, {
      type: seed.chat?.type ?? "channel",
      id: Number(numeric)
    });
  }

  if (seed.member !== null) {
    members.set(`${bot.botId}:${chatId}`, seed.member ?? ADMIN);
  }

  return { id: rows[0]!.id, chatId, bot };
}

/** Makes a channel due for verification again (the queue skips a channel touched in the last minute). */
async function age(...ids: string[]) {
  for (const id of ids) {
    await getAdminSql()`
      UPDATE awcms_channel_accounts SET updated_at = now() - interval '5 minutes'
      WHERE id = ${id}
    `;
  }
}

const FIXTURE_ACTOR = "a1157000-0000-4000-8000-0000000000ff";
let articleSeq = 0;

async function seedArticle(tenantId: string): Promise<string> {
  articleSeq += 1;

  const rows = (await getAdminSql()`
    INSERT INTO awcms_blog_posts
      (tenant_id, author_tenant_user_id, title, slug, content_json,
       content_text, status, visibility, published_at)
    VALUES (${tenantId}, ${FIXTURE_ACTOR}, 'Headline',
            ${`headline-${articleSeq}`}, '{}'::jsonb, 'Body', 'published',
            'public', ${new Date(Date.now() - 3600_000)})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

function snapshot(caption = "Hello channel.") {
  const built = buildContentSnapshot({
    title: "Headline",
    caption,
    linkUrl: "https://cms.example/blog/a/headline",
    media: null
  });

  if (!built.ok) throw new Error(`fixture: ${built.code}`);

  return built.snapshot;
}

function input(
  accountIds: string[],
  over: Partial<EnqueueInput> = {}
): EnqueueInput {
  return {
    source: { kind: "manual" },
    snapshot: snapshot(),
    mediaObjectId: null,
    accountIds,
    approvalRequired: false,
    notBefore: null,
    actorTenantUserId: null,
    correlationId: "corr-1157",
    ...over
  };
}

const enqueue = (tenantId: string, value: EnqueueInput) =>
  inTenant(tenantId, (tx) =>
    enqueuePublication(tx, tenantId, value, { publishers, registry })
  );

const verify = (tenantId: string) =>
  verifyTelegramChannels(roleSql(), tenantId, {
    verification: publishers,
    credentials,
    http: botHttp,
    env: ENV
  });

function dispatch(
  tenantId: string,
  over: Partial<Parameters<typeof dispatchSocialPublishQueue>[2]> = {}
) {
  return dispatchSocialPublishQueue(roleSql(), tenantId, {
    publishers,
    credentials,
    health: publishers,
    sources: PUBLICATION_SOURCE_CHECKS,
    registry,
    env: ENV,
    clock: at(0),
    http: () => botHttp,
    ...over
  });
}

type JobRow = {
  id: string;
  channel_account_id: string;
  status: string;
  attempt_count: number;
  failure_code: string | null;
  external_post_id: string | null;
  external_post_url: string | null;
  next_attempt_at: Date;
};

async function jobsOf(publicationId: string): Promise<JobRow[]> {
  return (await getAdminSql()`
    SELECT id, channel_account_id, status, attempt_count, failure_code,
           external_post_id, external_post_url, next_attempt_at
    FROM awcms_social_publish_jobs WHERE publication_id = ${publicationId}
    ORDER BY created_at, id
  `) as JobRow[];
}

const byAccount = (rows: JobRow[], accountId: string) =>
  rows.find((row) => row.channel_account_id === accountId)!;

async function accountRow(id: string) {
  return (
    (await getAdminSql()`
      SELECT status, status_reason, version FROM awcms_channel_accounts
      WHERE id = ${id}
    `) as { status: string; status_reason: string | null; version: number }[]
  )[0]!;
}

async function healthRow(id: string) {
  return (
    (await getAdminSql()`
      SELECT state, reason_code FROM awcms_channel_account_health
      WHERE account_id = ${id}
    `) as { state: string; reason_code: string | null }[]
  )[0];
}

async function capabilityRow(id: string) {
  return (
    (await getAdminSql()`
      SELECT state, evidence_kind, evidence_ref FROM awcms_channel_account_capabilities
      WHERE account_id = ${id} AND capability = 'publish'
    `) as { state: string; evidence_kind: string; evidence_ref: string }[]
  )[0];
}

async function seedTenants(): Promise<void> {
  for (const [id, code] of [
    [TENANT_A, "tg1157-a"],
    [TENANT_B, "tg1157-b"]
  ] as const) {
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }
}

/** Verifies and returns the connected channels (a convenience for the delivery tests). */
async function connected(tenantId: string, ...channels: Channel[]) {
  await verify(tenantId);

  for (const channel of channels) {
    expect((await accountRow(channel.id)).status).toBe("connected");
  }
}

async function readinessAround(
  mutate: string,
  restore: string,
  check: () => Promise<{
    status: string;
    evidence: string;
  }> = checkWorkerSetupRoleGrants
): Promise<{ broken: { status: string; evidence: string }; restored: string }> {
  const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

  try {
    let broken: { status: string; evidence: string };

    await admin.unsafe(mutate);

    try {
      broken = await check();
    } finally {
      await admin.unsafe(restore);
    }

    return { broken, restored: (await check()).status };
  } finally {
    await admin.close({ timeout: 1 });
  }
}

async function statement(
  start: string,
  end: string,
  file: string = SQL_FILE
): Promise<string> {
  const text = await Bun.file(file).text();
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);

  if (from < 0 || to < 0) throw new Error(`no ${start} in ${file}`);

  return text.slice(from, to + end.length);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the Telegram channel connector against PostgreSQL", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;
    const url = new URL(process.env.DATABASE_URL!);

    url.username = ROLE;
    url.password = ROLE_PASSWORD;
    url.pathname = `/${database}`;

    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    dispatchSql = new Bun.SQL(url.toString(), { max: 2 });
  });

  afterAll(async () => {
    await dispatchSql?.close({ timeout: 1 });
    dispatchSql = undefined;
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    resetDatabaseCircuitBreakerForTests();
    botCalls.length = 0;
    chats.clear();
    members.clear();
    revokedTokens.clear();
    outage = false;
    sendAnswer = null;
    await seedTenants();
  });

  test("the dispatcher's connection IS awcms_social_dispatch", async () => {
    await assertConnectedAsSocialDispatchRole(roleSql());
  });

  test("2 bots x 3 channels and a second tenant: each channel is verified and posted with ITS OWN bot's token", async () => {
    const bot1 = await seedBot(TENANT_A);
    const bot2 = await seedBot(TENANT_A);
    const botB = await seedBot(TENANT_B);
    const a1 = await seedChannel(TENANT_A, bot1);
    const a2 = await seedChannel(TENANT_A, bot1);
    const a3 = await seedChannel(TENANT_A, bot2);
    const b1 = await seedChannel(TENANT_B, botB);

    // Nothing is usable before it is verified (ACCOUNT_PENDING), and enqueue
    // says so rather than creating a job.
    const early = await enqueue(TENANT_A, input([a1.id, a2.id, a3.id]));

    expect(early.jobsCreated).toBe(0);
    expect(early.accounts.map((account) => account.outcome)).toEqual([
      "refused",
      "refused",
      "refused"
    ]);

    const verified = await verify(TENANT_A);

    expect(verified).toMatchObject({ checked: 3, connected: 3, errors: 0 });
    // Tenant B's channel was not touched by tenant A's pass.
    expect((await accountRow(b1.id)).status).toBe("pending");

    for (const channel of [a1, a2, a3]) {
      expect((await accountRow(channel.id)).status).toBe("connected");
      expect(await healthRow(channel.id)).toEqual({
        state: "ok",
        reason_code: null
      });
      expect(await capabilityRow(channel.id)).toMatchObject({
        state: "granted",
        evidence_kind: "scope_list_hash"
      });

      const asked = botCalls.filter((call) => call.chat === channel.chatId);

      expect(asked.map((call) => call.method)).toEqual([
        "getChat",
        "getChatMember"
      ]);
      expect(asked.every((call) => call.token === channel.bot.token)).toBe(
        true
      );
    }

    // One audit row per transition, ids and a closed code only.
    const audits = (await getAdminSql()`
      SELECT action, resource_type, attributes FROM awcms_audit_events
      WHERE module_key = 'social_publishing'
        AND action = 'social_publishing.telegram_channel.verified'
    `) as { action: string; resource_type: string; attributes: unknown }[];

    expect(audits).toHaveLength(3);
    expect(audits.every((row) => row.resource_type === "channel_account")).toBe(
      true
    );

    await verify(TENANT_B);
    expect((await accountRow(b1.id)).status).toBe("connected");

    // A second verification pass asks about nothing: nothing is due.
    botCalls.length = 0;
    expect(await verify(TENANT_A)).toMatchObject({ checked: 0 });
    expect(botCalls).toEqual([]);

    // Publish.
    const pubA = await enqueue(TENANT_A, input([a1.id, a2.id, a3.id]));
    const pubB = await enqueue(TENANT_B, input([b1.id]));

    expect(pubA.jobsCreated).toBe(3);
    expect(pubB.jobsCreated).toBe(1);
    botCalls.length = 0;

    expect((await dispatch(TENANT_A)).published).toBe(3);
    // B untouched by A's pass.
    expect(
      (await jobsOf(pubB.publicationId!)).every(
        (job) => job.status === "queued"
      )
    ).toBe(true);

    for (const channel of [a1, a2, a3]) {
      const sent = posts().filter((call) => call.chat === channel.chatId);

      expect(sent).toHaveLength(1);
      expect(sent[0]!.token).toBe(channel.bot.token);
      expect(sent[0]!.method).toBe("sendMessage");
    }

    expect((await dispatch(TENANT_B)).published).toBe(1);
    expect(posts().filter((call) => call.chat === b1.chatId)[0]!.token).toBe(
      botB.token
    );

    const rows = await jobsOf(pubA.publicationId!);

    for (const channel of [a1, a2, a3]) {
      const job = byAccount(rows, channel.id);

      expect(job.status).toBe("published");
      expect(job.external_post_id).toMatch(/^[1-9][0-9]*$/);
      // A numeric channel has no public link.
      expect(job.external_post_url).toBeNull();
    }

    // A replayed pass posts nothing again.
    const before = posts().length;

    await dispatch(TENANT_A, { clock: at(60) });
    expect(posts()).toHaveLength(before);
  });

  const wrongRights: [string, Parameters<typeof seedChannel>[2], string][] = [
    [
      "an administrator without the post right",
      { member: { status: "administrator", can_post_messages: false } },
      "TG_RIGHTS_RIGHT_MISSING"
    ],
    [
      "a bot that is only a member",
      { member: { status: "member" } },
      "TG_RIGHTS_NOT_ADMIN"
    ],
    [
      "a bot that left or was removed",
      { member: { status: "kicked" } },
      "TG_RIGHTS_NOT_ADMIN"
    ],
    [
      "a supergroup instead of a channel",
      { chat: { type: "supergroup" } },
      "TG_RIGHTS_NOT_A_CHANNEL"
    ],
    [
      "a channel id Telegram does not know (foreign or deleted)",
      { chat: null, member: null },
      "TG_RIGHTS_CHAT_UNREACHABLE"
    ],
    [
      "a channel the bot is not in",
      { member: null },
      "TG_RIGHTS_CHAT_UNREACHABLE"
    ]
  ];

  for (const [label, seed, reason] of wrongRights) {
    test(`wrong admin rights (${label}): the channel never becomes usable and nothing is enqueued`, async () => {
      const bot = await seedBot(TENANT_A);
      const channel = await seedChannel(TENANT_A, bot, seed);

      expect(await verify(TENANT_A)).toMatchObject({
        checked: 1,
        connected: 0,
        degraded: 0
      });
      expect((await accountRow(channel.id)).status).toBe("pending");
      expect(await healthRow(channel.id)).toEqual({
        state: "failing",
        reason_code: reason
      });
      expect(await capabilityRow(channel.id)).toBeUndefined();

      const result = await enqueue(TENANT_A, input([channel.id]));

      expect(result.jobsCreated).toBe(0);
      expect(result.accounts[0]).toMatchObject({
        outcome: "refused",
        reason: "ACCOUNT_PENDING"
      });
      expect(posts()).toEqual([]);

      // Asked again only after the one-minute window (and never written twice).
      botCalls.length = 0;
      await verify(TENANT_A);
      expect(botCalls).toEqual([]);
    });
  }

  test("a numeric id Telegram resolves to another chat is refused (ID_MISMATCH); a rejected token is refused (TOKEN_REJECTED)", async () => {
    const bot = await seedBot(TENANT_A);
    const mismatched = await seedChannel(TENANT_A, bot);

    chats.set(mismatched.chatId, { type: "channel", id: -1009999999999 });

    const other = await seedBot(TENANT_A);
    const rejected = await seedChannel(TENANT_A, other);

    revokedTokens.add(other.token);
    await verify(TENANT_A);

    expect((await healthRow(mismatched.id))?.reason_code).toBe(
      "TG_RIGHTS_ID_MISMATCH"
    );
    expect((await healthRow(rejected.id))?.reason_code).toBe(
      "TG_RIGHTS_TOKEN_REJECTED"
    );
    expect((await accountRow(mismatched.id)).status).toBe("pending");
    expect((await accountRow(rejected.id)).status).toBe("pending");
  });

  test("an outage while ASKING records nothing (an outage is not a verdict) and the channel is verified later", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    outage = true;
    expect(await verify(TENANT_A)).toMatchObject({
      checked: 0,
      unavailable: 1
    });
    expect(await healthRow(channel.id)).toBeUndefined();
    expect((await accountRow(channel.id)).status).toBe("pending");

    outage = false;
    expect(await verify(TENANT_A)).toMatchObject({ connected: 1 });
  });

  test("the verification pass has a wall-clock budget: channels it does not reach stay pending and are asked first at the next pass (audit LOW-3)", async () => {
    const bot = await seedBot(TENANT_A);
    const first = await seedChannel(TENANT_A, bot);
    const second = await seedChannel(TENANT_A, bot);
    const third = await seedChannel(TENANT_A, bot);
    let now = 1_000_000;
    // The clock moves 6 s per reading: with a 10 s budget the deadline passes
    // after the first channel was started.
    const tick = () => (now += 6_000);
    const limited = await verifyTelegramChannels(roleSql(), TENANT_A, {
      verification: publishers,
      credentials,
      http: botHttp,
      env: ENV,
      budgetMs: 10_000,
      clock: tick
    });

    expect(limited.deferred).toBeGreaterThanOrEqual(1);
    expect(limited.checked + limited.deferred).toBe(3);

    const statuses = await Promise.all(
      [first, second, third].map(
        async (channel) => (await accountRow(channel.id)).status
      )
    );

    // Only the channels the pass reached were verified; the others are still
    // pending (fail-closed), not failed and not connected.
    expect(statuses.filter((status) => status === "connected")).toHaveLength(
      limited.connected
    );
    expect(statuses.filter((status) => status === "pending")).toHaveLength(
      limited.deferred
    );

    // The next pass (a normal budget) finishes the rest.
    const rest = await verify(TENANT_A);

    expect(rest.deferred).toBe(0);
    expect(rest.connected).toBe(limited.deferred);

    for (const channel of [first, second, third]) {
      expect((await accountRow(channel.id)).status).toBe("connected");
    }
  });

  test("a channel of a bot that is not connected is never asked about, and its token is never decrypted", async () => {
    const bot = await seedBot(TENANT_A, { status: "pending" });
    const channel = await seedChannel(TENANT_A, bot);

    expect(await verify(TENANT_A)).toMatchObject({ checked: 0 });
    expect(botCalls).toEqual([]);
    expect((await accountRow(channel.id)).status).toBe("pending");
  });

  test("an administrator's `denied` publish capability is never overwritten by a verification", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await getAdminSql()`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, matrix_version)
      VALUES (${TENANT_A}, ${channel.id}, 'publish', 'denied', 1)
    `;
    await verify(TENANT_A);

    expect((await accountRow(channel.id)).status).toBe("connected");
    expect((await capabilityRow(channel.id))?.state).toBe("denied");

    const result = await enqueue(TENANT_A, input([channel.id]));

    expect(result.jobsCreated).toBe(0);
  });

  test("rights lost after verification: nothing is posted, the account degrades, siblings are held, and a later verification reconnects it", async () => {
    const bot = await seedBot(TENANT_A);
    const a = await seedChannel(TENANT_A, bot);
    const b = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, a, b);

    const pub = await enqueue(TENANT_A, input([a.id, b.id]));

    expect(pub.jobsCreated).toBe(2);
    botCalls.length = 0;
    // Telegram: the bot was removed from channel `a` since it was verified.
    members.set(`${bot.botId}:${a.chatId}`, { status: "left" });

    const result = await dispatch(TENANT_A);

    expect(result.published).toBe(1);
    expect(result.failed).toBe(1);
    // The channel the bot lost was never posted to: only its membership was read.
    expect(posts().filter((call) => call.chat === a.chatId)).toEqual([]);
    expect((await accountRow(a.id)).status).toBe("degraded");
    expect(byAccount(await jobsOf(pub.publicationId!), a.id)).toMatchObject({
      status: "failed",
      failure_code: "NEEDS_REAUTH"
    });
    expect(byAccount(await jobsOf(pub.publicationId!), b.id).status).toBe(
      "published"
    );

    // A new publication to the degraded channel is HELD, not failed, and not sent.
    const next = await enqueue(TENANT_A, input([a.id]));

    expect(next.accounts[0]).toMatchObject({
      outcome: "refused",
      reason: "ACCOUNT_DEGRADED"
    });

    // Rights restored: the verification pass (it lists degraded channels too)
    // reconnects it.
    members.set(`${bot.botId}:${a.chatId}`, ADMIN);
    await age(a.id);
    expect(await verify(TENANT_A)).toMatchObject({ connected: 1 });
    expect((await accountRow(a.id)).status).toBe("connected");
  });

  test("rights lost between verification and enqueue: a degraded verdict from the pass moves a connected channel to degraded", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);
    // The pass only lists pending and degraded channels, so a connected one is
    // degraded by the delivery-time check (above) or by an operator; here the
    // fixed-body function is called as the dispatcher would.
    await roleSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;

      const rows = (await tx`
        SELECT awcms_social_report_telegram_channel_check(
          ${TENANT_A}::uuid, ${channel.id}::uuid, 'NOT_ADMIN'
        ) AS code
      `) as { code: string }[];

      expect(rows[0]!.code).toBe("DEGRADED");
    });
    expect(await accountRow(channel.id)).toMatchObject({
      status: "degraded",
      status_reason: "TG_RIGHTS_NOT_ADMIN"
    });
  });

  test("a revoked or disabled bot stops its channels: no call is made", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);

    const pub = await enqueue(TENANT_A, input([channel.id]));

    expect(pub.jobsCreated).toBe(1);
    botCalls.length = 0;
    await getAdminSql()`
      UPDATE awcms_channel_accounts SET status = 'disabled' WHERE id = ${bot.id}
    `;

    await dispatch(TENANT_A);

    expect(botCalls).toEqual([]);
    expect(
      byAccount(await jobsOf(pub.publicationId!), channel.id)
    ).toMatchObject({
      status: "failed"
    });
    // Issue #1712: disabling the bot also withdrew its "may publish" marker
    // (the guard trigger of sql/660), so the dispatcher no longer sees the bot
    // at all (sql/661) and the binding is reported invalid, terminal, before
    // any credential is read. Before the marker it read `ACCOUNT_DISABLED`.
    expect(
      byAccount(await jobsOf(pub.publicationId!), channel.id).failure_code
    ).toContain("ACCOUNT_CONTAINER_BINDING_INVALID");
    expect(
      (
        (await getAdminSql()`
          SELECT publish_authorized FROM awcms_channel_accounts WHERE id = ${bot.id}
        `) as { publish_authorized: boolean }[]
      )[0]!.publish_authorized
    ).toBe(false);
  });

  test("the bot is not a publishing target, and the channel never uses a token stored on itself", async () => {
    const bot = await seedBot(TENANT_A);
    const other = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);

    const refused = await enqueue(TENANT_A, input([bot.id]));

    expect(refused.jobsCreated).toBe(0);
    expect(refused.accounts[0]).toMatchObject({
      outcome: "refused",
      reason: "NOT_A_PUBLISHER"
    });

    // Somebody points the channel's own secret reference at ANOTHER bot's token.
    await getAdminSql()`
      UPDATE awcms_channel_accounts SET secret_id = ${other.secretId}
      WHERE id = ${channel.id}
    `;

    const pub = await enqueue(TENANT_A, input([channel.id]));

    botCalls.length = 0;
    await dispatch(TENANT_A);

    const sent = posts();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.token).toBe(bot.token);
    expect(pub.jobsCreated).toBe(1);
  });

  test("a duplicate scheduled send posts once", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);

    const articleId = await seedArticle(TENANT_A);
    const source = {
      kind: "article" as const,
      articleId,
      trigger: "post_published" as const
    };
    const first = await enqueue(TENANT_A, input([channel.id], { source }));
    const second = await enqueue(TENANT_A, input([channel.id], { source }));

    expect(first.jobsCreated).toBe(1);
    expect(second.jobsCreated).toBe(0);
    expect(second.publicationId).toBe(first.publicationId);

    botCalls.length = 0;
    await dispatch(TENANT_A);
    await dispatch(TENANT_A, { clock: at(30) });

    expect(posts()).toHaveLength(1);
  });

  test("provider backoff and per-channel partial failure: a published sibling is never replayed", async () => {
    const bot = await seedBot(TENANT_A);
    const throttled = await seedChannel(TENANT_A, bot);
    const rejected = await seedChannel(TENANT_A, bot);
    const fine = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, throttled, rejected, fine);

    const pub = await enqueue(
      TENANT_A,
      input([throttled.id, rejected.id, fine.id])
    );

    let throttledOnce = false;

    sendAnswer = (call) => {
      if (call.chat === throttled.chatId && !throttledOnce) {
        throttledOnce = true;

        return reply(429, {
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 120",
          parameters: { retry_after: 120 }
        });
      }

      if (call.chat === rejected.chatId) {
        return reply(400, {
          ok: false,
          error_code: 400,
          description: "Bad Request: message is too long"
        });
      }

      return null as never;
    };
    botCalls.length = 0;

    const first = await dispatch(TENANT_A);
    const rows = await jobsOf(pub.publicationId!);

    expect(first.published).toBe(1);
    expect(first.failed).toBe(1);
    expect(first.retried).toBe(1);
    expect(byAccount(rows, fine.id).status).toBe("published");
    expect(byAccount(rows, rejected.id)).toMatchObject({
      status: "failed",
      failure_code: "TG_CONTENT_REJECTED"
    });
    expect(byAccount(rows, throttled.id).status).toBe("retry_wait");
    expect(
      byAccount(rows, throttled.id).next_attempt_at.getTime()
    ).toBeGreaterThanOrEqual(Date.now() + 119_000);

    // Past the backoff only the throttled job goes out; nothing is replayed.
    const before = posts().filter((call) => call.chat === fine.chatId).length;

    await dispatch(TENANT_A, { clock: at(10) });

    expect(
      byAccount(await jobsOf(pub.publicationId!), throttled.id).status
    ).toBe("published");
    expect(posts().filter((call) => call.chat === fine.chatId)).toHaveLength(
      before
    );
    expect(
      posts().filter((call) => call.chat === rejected.chatId)
    ).toHaveLength(1);
  });

  test("a lost answer is UNCERTAIN: the job waits for an operator and is never sent again by the dispatcher", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);

    const pub = await enqueue(TENANT_A, input([channel.id]));

    sendAnswer = () => "lost";
    botCalls.length = 0;

    const result = await dispatch(TENANT_A);

    expect(result.unknown).toBe(1);
    expect(
      byAccount(await jobsOf(pub.publicationId!), channel.id)
    ).toMatchObject({
      status: "needs_reconciliation",
      failure_code: "TG_ANSWER_LOST"
    });

    sendAnswer = null;
    await dispatch(TENANT_A, { clock: at(60) });
    expect(posts()).toHaveLength(1);
  });

  test("a public channel keeps the t.me link of its post", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot, {
      username: "@kalteng_news"
    });

    // `@name` resolves to whatever numeric id Telegram has; the claim is not
    // the numeric one, so the fixture states what Telegram answers.
    chats.set(channel.chatId, { type: "channel", id: -1001234567000 });
    await connected(TENANT_A, channel);

    const pub = await enqueue(TENANT_A, input([channel.id]));

    await dispatch(TENANT_A);

    const job = byAccount(await jobsOf(pub.publicationId!), channel.id);

    expect(job.status).toBe("published");
    expect(job.external_post_url).toBe(
      `https://t.me/kalteng_news/${job.external_post_id}`
    );
  });

  test("privacy: the bot token is in no row, event, audit line or health row, and no chat id is in an audit attribute", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);
    await enqueue(TENANT_A, input([channel.id]));
    sendAnswer = (call) =>
      reply(400, {
        ok: false,
        error_code: 400,
        description: `Bad Request: bot${call.token} cannot post to ${call.chat}`
      });
    await dispatch(TENANT_A);

    const secret = bot.token.split(":")[1]!;
    const leaked = (await getAdminSql()`
      SELECT
        (SELECT count(*) FROM awcms_social_publish_jobs
          WHERE coalesce(last_error, '') || coalesce(failure_code, '') || coalesce(external_post_url, '') LIKE ${`%${secret}%`})
        + (SELECT count(*) FROM awcms_social_publish_attempts
            WHERE coalesce(error_message, '') || coalesce(error_code, '') LIKE ${`%${secret}%`})
        + (SELECT count(*) FROM awcms_audit_events
            WHERE attributes::text || coalesce(message, '') LIKE ${`%${secret}%`}
               OR attributes::text LIKE ${`%${channel.chatId}%`})
        + (SELECT count(*) FROM awcms_domain_events WHERE payload::text LIKE ${`%${secret}%`})
        + (SELECT count(*) FROM awcms_channel_account_health
            WHERE coalesce(reason_code, '') LIKE ${`%${secret}%`})
        + (SELECT count(*) FROM awcms_channel_accounts
            WHERE coalesce(status_reason, '') LIKE ${`%${secret}%`})
        AS n
    `) as { n: number }[];

    expect(Number(leaked[0]!.n)).toBe(0);
  });

  test("RLS: the role reads the bot token of a connected bot with a live channel, in its own tenant only; nothing else", async () => {
    const bot = await seedBot(TENANT_A);
    const idle = await seedBot(TENANT_A);
    const botB = await seedBot(TENANT_B);

    await seedChannel(TENANT_A, bot);
    await seedChannel(TENANT_B, botB);

    const seen = await withTenantOrThrow(roleSql(), TENANT_A, async (tx) => {
      const rows = (await tx`
        SELECT id FROM awcms_channel_secrets
      `) as { id: string }[];

      return rows.map((row) => row.id);
    });

    expect(seen).toEqual([bot.secretId]);
    expect(seen).not.toContain(idle.secretId);
    expect(seen).not.toContain(botB.secretId);
  });

  test("the role cannot write around the verification function, and the function is closed", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);
    const attempt = (run: (tx: Bun.SQL) => Promise<unknown>) =>
      attemptAsRole(TENANT_A, run);

    // Direct writes: refused whatever the value.
    expect(
      await attempt(
        (tx) =>
          tx`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${channel.id}`
      )
    ).toBe("42501");
    expect(
      await attempt(
        (tx) =>
          tx`INSERT INTO awcms_channel_account_capabilities
               (tenant_id, account_id, capability, state, evidence_kind, evidence_ref, matrix_version, verified_at)
             VALUES (${TENANT_A}, ${channel.id}, 'publish', 'granted', 'scope_list_hash', 'x', 1, now())`
      )
    ).toBe("42501");
    expect(
      await attempt(
        (tx) =>
          tx`UPDATE awcms_channel_account_health SET state = 'ok' WHERE account_id = ${channel.id}`
      )
    ).toBe("42501");

    // The function: another tenant (42501), another verdict (22023), a bot.
    expect(
      await attempt(
        (tx) =>
          tx`SELECT awcms_social_report_telegram_channel_check(${TENANT_B}::uuid, ${channel.id}::uuid, 'OK')`
      )
    ).toBe("42501");
    expect(
      await attempt(
        (tx) =>
          tx`SELECT awcms_social_report_telegram_channel_check(${TENANT_A}::uuid, ${channel.id}::uuid, 'MAYBE')`
      )
    ).toBe("22023");
    expect(
      await attempt(async (tx) => {
        const rows = (await tx`
          SELECT awcms_social_report_telegram_channel_check(${TENANT_A}::uuid, ${bot.id}::uuid, 'OK') AS code
        `) as { code: string }[];

        expect(rows[0]!.code).toBe("NOT_A_CHANNEL");
      })
    ).toBe("allowed");
    expect(await accountRow(bot.id)).toMatchObject({ status: "connected" });
    expect((await accountRow(channel.id)).status).toBe("pending");
  });

  test("a job's post reference is bounded for Telegram: an id or URL of another shape is refused", async () => {
    const bot = await seedBot(TENANT_A);
    const channel = await seedChannel(TENANT_A, bot);

    await connected(TENANT_A, channel);

    const pub = await enqueue(TENANT_A, input([channel.id]));
    const job = (await jobsOf(pub.publicationId!))[0]!;
    const attempt = (id: string | null, url: string | null) =>
      attemptAsRole(TENANT_A, async (tx) => {
        await tx`
          UPDATE awcms_social_publish_jobs
          SET status = 'publishing', attempt_count = 1,
              next_attempt_at = now() + interval '5 minutes'
          WHERE id = ${job.id}
        `;
        await tx`
          UPDATE awcms_social_publish_jobs
          SET status = 'published', external_post_id = ${id},
              external_post_url = ${url}, published_at = now(),
              failure_code = NULL, last_error = NULL, updated_at = now()
          WHERE id = ${job.id}
        `;
      });

    expect(await attempt("42", null)).toBe("allowed");
    expect(await attempt("42", "https://t.me/kalteng_news/42")).toBe("allowed");
    expect(await attempt("42", "https://t.me/kalteng_news/43")).not.toBe(
      "allowed"
    );
    expect(
      await attempt("42", "https://evil.example/kalteng_news/42")
    ).not.toBe("allowed");
    expect(await attempt("42", "https://t.me/c/123/42")).not.toBe("allowed");
    expect(await attempt("0", null)).not.toBe("allowed");
    expect(await attempt("42abc", null)).not.toBe("allowed");
    expect(await attempt("123_456", null)).not.toBe("allowed");
  });

  describe("readiness pins the Telegram controls (mutations FAIL, restore passes)", () => {
    test("readiness and both probes pass on the migrated database", async () => {
      expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");

      const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

      try {
        expect(await probeSocialDispatchSecretVisibility(admin)).toEqual({
          ran: true
        });
        expect(await probeSocialDispatchWriteBoundary(admin)).toEqual({
          ran: true
        });
        expect(await probeSocialTelegramChannelCheck(admin)).toEqual({
          ran: true
        });
      } finally {
        await admin.close({ timeout: 1 });
      }
    });

    const secretWidenings: [string, (s: string) => string][] = [
      [
        "a bot that is not connected admitted",
        (s) =>
          s.replace("AND b.status = 'connected'", "AND b.status <> 'revoked'")
      ],
      [
        "a revoked channel admitted",
        (s) =>
          s.replace(
            "AND ch.status IN ('pending', 'connected', 'degraded')",
            "AND ch.status IS NOT NULL"
          )
      ],
      [
        "the channel requirement dropped (any live bot token)",
        (s) =>
          s.replace(
            "AND ch.provider = 'telegram'\n          AND ch.account_kind = 'channel'",
            "AND true"
          )
      ],
      [
        "the child's provider test dropped",
        (s) => s.replace("AND ch.provider = 'telegram'", "AND true")
      ],
      [
        "the child's kind test dropped (a bot as its child)",
        (s) => s.replace("AND ch.account_kind = 'channel'", "AND true")
      ],
      [
        "the parent's provider test dropped",
        (s) => s.replace("AND b.provider = 'telegram'", "AND true")
      ],
      [
        "the parent's kind test dropped",
        (s) => s.replace("AND b.account_kind = 'bot'", "AND true")
      ],
      [
        "another purpose admitted",
        (s) => s.replace("purpose = 'bot_token'", "purpose IS NOT NULL")
      ]
    ];

    for (const [label, widen] of secretWidenings) {
      test(`the secret policy with ${label} FAILS readiness, by the pin AND the probe`, async () => {
        const name = "awcms_channel_secrets_social_dispatch_publish";
        const original = await statement(
          `CREATE POLICY ${name}\n`,
          "\n  );",
          SECRET_POLICY_FILE
        );
        const mutated = widen(original);

        expect(mutated).not.toBe(original);

        const outcome = await readinessAround(
          `DROP POLICY ${name} ON awcms_channel_secrets; ${mutated}`,
          `DROP POLICY IF EXISTS ${name} ON awcms_channel_secrets; ${original}`
        );

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.broken.evidence).toContain(name);
        expect(outcome.restored).toBe("pass");

        const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
        let finding: string | undefined;

        try {
          await admin.unsafe(
            `DROP POLICY ${name} ON awcms_channel_secrets; ${mutated}`
          );
          finding = (await probeSocialDispatchSecretVisibility(admin)).finding;
        } finally {
          await admin.unsafe(
            `DROP POLICY IF EXISTS ${name} ON awcms_channel_secrets; ${original}`
          );
          await admin.close({ timeout: 1 });
        }

        expect(finding, label).toContain("awcms_social_dispatch saw");
      });
    }

    const writeWidenings: [string, string, (s: string) => string][] = [
      [
        "awcms_social_publish_jobs",
        "the Telegram message id any text",
        (s) =>
          s.replace(
            "provider = 'telegram'\n        AND external_post_id ~ '^[1-9][0-9]{0,15}$'",
            "provider = 'telegram'\n        AND external_post_id IS NOT NULL"
          )
      ],
      [
        "awcms_social_publish_jobs",
        "the Telegram URL any host",
        (s) =>
          s.replace(
            "AND external_post_url ~ '^https://t\\.me/[A-Za-z][A-Za-z0-9_]{4,31}/[1-9][0-9]{0,15}$'",
            "AND external_post_url IS NOT NULL"
          )
      ],
      [
        "awcms_social_publish_jobs",
        "the Telegram URL not tied to the job's own message id",
        (s) =>
          s.replace(
            "AND right(external_post_url, length(external_post_id) + 1)\n          = '/' || external_post_id",
            "AND true"
          )
      ],
      [
        "awcms_audit_events",
        "a channel audit row on any resource type",
        (s) => s.replace("AND resource_type = 'channel_account'", "AND true")
      ]
    ];

    for (const [table, label, widen] of writeWidenings) {
      test(`${table} with ${label} FAILS readiness`, async () => {
        const name =
          table === "awcms_audit_events"
            ? "awcms_audit_events_social_dispatch_insert"
            : "awcms_social_publish_jobs_social_dispatch_update";
        const original = await statement(`CREATE POLICY ${name}\n`, "\n  );");
        const mutated = widen(original);

        expect(mutated).not.toBe(original);

        const outcome = await readinessAround(
          `DROP POLICY ${name} ON ${table}; ${mutated}`,
          `DROP POLICY IF EXISTS ${name} ON ${table}; ${original}`
        );

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.broken.evidence).toContain(name);
        expect(outcome.restored).toBe("pass");
      });
    }

    test("the verification function with its bot-connected condition removed FAILS readiness", async () => {
      const fn = "awcms_social_report_telegram_channel_check";
      const original = await statement(
        `CREATE OR REPLACE FUNCTION ${fn}(`,
        "$function$;",
        AUTHORIZATION_SQL_FILE
      );
      const mutated = original.replace(
        "IF NOT FOUND OR v_parent_status IS DISTINCT FROM 'connected' THEN",
        "IF NOT FOUND THEN"
      );

      expect(mutated).not.toBe(original);

      const outcome = await readinessAround(mutated, original);

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(fn);
      expect(outcome.restored).toBe("pass");
    });

    const functionMutations: [string, string, string][] = [
      [
        "an administrator's denied capability overwritten",
        "          updated_at = now()\n      WHERE awcms_channel_account_capabilities.state = 'granted';",
        "          updated_at = now(), state = 'granted';"
      ],
      [
        "a bot that is not connected accepted as the channel's parent",
        "IF NOT FOUND OR v_parent_status IS DISTINCT FROM 'connected' THEN",
        "IF NOT FOUND THEN"
      ],
      [
        "the tenant binding removed",
        "     OR p_tenant_id IS DISTINCT FROM\n        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN\n    RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: the tenant is not the transaction tenant'",
        "     OR false THEN\n    RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: the tenant is not the transaction tenant'"
      ]
    ];

    for (const [label, from, to] of functionMutations) {
      test(`the verdict function with ${label} FAILS the behavioural probe (not only the pin)`, async () => {
        const original = await statement(
          "CREATE OR REPLACE FUNCTION awcms_social_report_telegram_channel_check(",
          "$function$;",
          AUTHORIZATION_SQL_FILE
        );
        const mutated = original.replace(from, to);

        expect(mutated).not.toBe(original);

        const outcome = await readinessAround(mutated, original, async () => {
          const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

          try {
            const result = await probeSocialTelegramChannelCheck(admin);

            return {
              status: result.finding ? "fail" : "pass",
              evidence: result.finding ?? ""
            };
          } finally {
            await admin.close({ timeout: 1 });
          }
        });

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.broken.evidence).toContain(
          "awcms_social_report_telegram_channel_check"
        );
        expect(outcome.restored).toBe("pass");
      });
    }

    test("a direct write on the capabilities granted to the role FAILS readiness", async () => {
      const outcome = await readinessAround(
        `GRANT INSERT (tenant_id, account_id, capability, state, matrix_version) ON awcms_channel_account_capabilities TO ${ROLE}`,
        `REVOKE INSERT ON awcms_channel_account_capabilities FROM ${ROLE}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.restored).toBe("pass");
    });
  });
});
