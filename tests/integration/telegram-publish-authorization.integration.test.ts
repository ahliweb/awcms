/**
 * The explicit "may publish" marker of a Telegram bot against PostgreSQL (Issue
 * #1712, ADR-0180 option (b), owner decision of 2 December 2026).
 *
 * The publishing dispatcher (`awcms_social_dispatch`) must never be able to read
 * or use the token of a bot no person authorised to publish, even when that bot
 * is `connected`, is the parent of a live channel and is also used for customer
 * conversations. Proved here with REAL logins as the two non-application roles
 * (not `SET ROLE` from a superuser):
 *
 *   * the dispatcher sees the secret and the account row of the authorised bot
 *     and NOT those of the unauthorised one, in the same tenant;
 *   * it cannot write the marker (nor any account column), and neither can the
 *     owner of the verification function (`awcms_social_credential_report`);
 *   * the verification function answers `NOT_A_CHANNEL` for a channel of an
 *     unauthorised bot and writes nothing;
 *   * the application's writer sets and withdraws the marker, refuses a bot
 *     that is not connected and an account that is no Telegram bot, and is
 *     idempotent; the database clears the marker when the bot is revoked,
 *     disabled or deleted, and the credential write clears it on replacement;
 *   * registering a channel under an unauthorised bot is refused;
 *   * `security:readiness` goes red for each widening of the new controls (the
 *     marker correlation removed, `true OR`, the status loosened, the function's
 *     join relaxed, a write grant, a dropped guard, an open default).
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
  APP_ROLE_NAME,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  createAccount,
  writeAccountCredential
} from "../../src/modules/channel-accounts/application/account-directory";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { setBotPublishAuthorization } from "../../src/modules/channel-accounts/application/publish-authorization-directory";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  checkWorkerSetupRoleGrants,
  probeSocialDispatchSecretVisibility,
  probeSocialTelegramChannelCheck
} from "../../scripts/security-readiness";
import {
  pinChannelAccountsAccessGuards,
  probeChannelAccountsAccessGuards
} from "../../scripts/lib/channel-accounts-access-guards";

const TENANT_A = "a1712000-0000-4000-8000-00000000000a";
const TENANT_B = "a1712000-0000-4000-8000-00000000000b";
const DISPATCH = "awcms_social_dispatch";
const REPORT = "awcms_social_credential_report";
const PASSWORD = "t1712-fixture-password";
const MIGRATION =
  "sql/661_awcms_social_dispatch_require_bot_publish_authorization.sql";
const SCHEMA_MIGRATION =
  "sql/660_awcms_channel_accounts_publish_authorization.sql";
// Issue #1147: sql/775 re-created the secret policy (Instagram admitted beside
// Facebook), so it is the CURRENT definition a mutation is restored to. The
// account policy and the verification function are still sql/661's.
const SECRETS_POLICY_MIGRATION =
  "sql/1110_awcms_channel_connection_purpose.sql";
const SECRETS_POLICY = "awcms_channel_secrets_social_dispatch_publish";
const ACCOUNTS_POLICY = "awcms_channel_accounts_social_dispatch_providers";
const VERDICT_FN = "awcms_social_report_telegram_channel_check";
const GUARD_FN = "awcms_channel_accounts_publish_authorization_guard";
const CREATE_GUARD_TRIGGER = `CREATE TRIGGER ${GUARD_FN} BEFORE INSERT OR UPDATE ON awcms_channel_accounts FOR EACH ROW EXECUTE FUNCTION ${GUARD_FN}()`;

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 3) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(23)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);
const ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true",
  SOCIAL_PUBLISHING_ENABLED: "true",
  SOCIAL_PUBLISHING_TELEGRAM_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const publishers = createChannelAccountPortAdapter({ env: ENV });

const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

let dispatchSql: Bun.SQL | undefined;
let reportSql: Bun.SQL | undefined;

function loginUrl(user: string, database: string): string {
  const url = new URL(process.env.DATABASE_URL!);

  url.username = user;
  url.password = PASSWORD;
  url.pathname = `/${database}`;

  return url.toString();
}

class Undone extends Error {}

/** Runs `run` as a real login in a tenant transaction and a savepoint always undone: `"allowed"`, or the SQLSTATE of the refusal. */
function attempt(
  login: Bun.SQL | undefined,
  tenantId: string,
  run: (tx: Bun.SQL) => Promise<unknown>
): Promise<string> {
  if (!login) throw new Error("the role login is not open");

  return login.begin(async (tx) => {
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

/** Reads as a real login inside a tenant transaction. */
function readAs<T>(
  login: Bun.SQL | undefined,
  tenantId: string,
  run: (tx: Bun.SQL) => Promise<T>
): Promise<T> {
  if (!login) throw new Error("the role login is not open");

  return login.begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

    return run(tx);
  }) as Promise<T>;
}

let seq = 7_120_000_000;
let chatSeq = 1_002_000_000_000;

type Bot = { id: string; secretId: string };

async function seedBot(
  tenantId: string,
  seed: { status?: string; authorized?: boolean } = {}
): Promise<Bot> {
  const botId = String((seq += 1));
  const secret = await inTenant(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "bot_token",
      plaintext: `${botId}:AAH-fixture-secret-0123456789`,
      createdBy: null
    })
  );
  const authorized = seed.authorized ?? false;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, secret_id, publish_authorized, publish_authorized_at)
    VALUES (${tenantId}, 'telegram', 'bot', ${botId}, ${`bot ${botId}`},
            'bot_token', ${seed.status ?? "connected"}, ${secret.secretId},
            ${authorized}, ${authorized ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, secretId: secret.secretId };
}

async function seedChannel(
  tenantId: string,
  bot: Bot,
  status = "pending"
): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, parent_account_id, updated_at)
    VALUES (${tenantId}, 'telegram', 'channel', ${`-100${(chatSeq += 1)}`},
            'channel', 'bot_token', ${status}, ${bot.id},
            now() - interval '5 minutes')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedPerson(tenantId: string): Promise<string> {
  const sql = getAdminSql();
  const tag = crypto.randomUUID().slice(0, 8);
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Admin ${tag}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];

  return (
    (await sql`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenantId}, ${identity[0]!.id})
      RETURNING id
    `) as { id: string }[]
  )[0]!.id;
}

const marker = async (id: string) =>
  (
    (await getAdminSql()`
      SELECT publish_authorized AS on, publish_authorized_at AS at, status
      FROM awcms_channel_accounts WHERE id = ${id}
    `) as { on: boolean; at: Date | null; status: string }[]
  )[0]!;

/** Source text of one statement of the migration (`start` through `end`). */
async function statement(
  start: string,
  end: string,
  file: string = MIGRATION
): Promise<string> {
  const text = await Bun.file(file).text();
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);

  if (from < 0 || to < 0) throw new Error(`no ${start} in ${file}`);

  return text.slice(from, to + end.length);
}

type Verdict = { status: string; evidence: string };

/** Applies `mutate`, runs `check`, ALWAYS applies `restore`, then runs `check` again. */
async function around(
  mutate: string,
  restore: string,
  check: () => Promise<Verdict>
): Promise<{ broken: Verdict; restored: string }> {
  const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

  try {
    let broken: Verdict;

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

const grantsCheck = async (): Promise<Verdict> => {
  const result = await checkWorkerSetupRoleGrants();

  return { status: result.status, evidence: result.evidence };
};

/** A check made of one of the behavioural probes, run on its own connection. */
function probeCheck(
  run: (db: Bun.SQL) => Promise<{ finding?: string } | string[] | null>
): () => Promise<Verdict> {
  return async () => {
    const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

    try {
      const result = await run(admin);
      const findings = Array.isArray(result)
        ? result
        : result?.finding
          ? [result.finding]
          : [];

      return {
        status: findings.length > 0 ? "fail" : "pass",
        evidence: findings.join("; ")
      };
    } finally {
      await admin.close({ timeout: 1 });
    }
  };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "the Telegram bot publish authorisation against PostgreSQL (#1712)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();

      const admin = getAdminSql();
      const database = (
        (await admin`SELECT current_database() AS name`) as { name: string }[]
      )[0]!.name;

      for (const role of [DISPATCH, REPORT]) {
        await admin.unsafe(`ALTER ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);
      }

      dispatchSql = new Bun.SQL(loginUrl(DISPATCH, database), { max: 2 });
      reportSql = new Bun.SQL(loginUrl(REPORT, database), { max: 2 });
    });

    afterAll(async () => {
      await dispatchSql?.close({ timeout: 1 });
      await reportSql?.close({ timeout: 1 });
      dispatchSql = undefined;
      reportSql = undefined;

      for (const role of [DISPATCH, REPORT]) {
        await getAdminSql().unsafe(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`);
      }

      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();

      for (const [id, code] of [
        [TENANT_A, "tg1712-a"],
        [TENANT_B, "tg1712-b"]
      ] as const) {
        await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
      }
    });

    test("the connections ARE the two roles, not the superuser", async () => {
      expect(
        (
          (await readAs(
            dispatchSql,
            TENANT_A,
            (tx) => tx`SELECT current_user AS u, session_user AS s`
          )) as { u: string; s: string }[]
        )[0]
      ).toEqual({ u: DISPATCH, s: DISPATCH });
      expect(
        (
          (await readAs(
            reportSql,
            TENANT_A,
            (tx) => tx`SELECT current_user AS u, session_user AS s`
          )) as { u: string; s: string }[]
        )[0]
      ).toEqual({ u: REPORT, s: REPORT });
    });

    test("the dispatcher reads the token and the row of the AUTHORISED bot only; a connected conversation bot with a live channel stays invisible", async () => {
      const publishing = await seedBot(TENANT_A, { authorized: true });
      const conversation = await seedBot(TENANT_A, { authorized: false });
      const foreign = await seedBot(TENANT_B, { authorized: true });

      await seedChannel(TENANT_A, publishing);
      await seedChannel(TENANT_A, conversation);
      await seedChannel(TENANT_B, foreign);

      const secrets = (await readAs(
        dispatchSql,
        TENANT_A,
        (tx) => tx`SELECT id FROM awcms_channel_secrets`
      )) as { id: string }[];

      expect(secrets.map((row) => row.id)).toEqual([publishing.secretId]);

      const bots = (await readAs(
        dispatchSql,
        TENANT_A,
        (tx) =>
          tx`SELECT id FROM awcms_channel_accounts WHERE account_kind = 'bot'`
      )) as { id: string }[];

      expect(bots.map((row) => row.id)).toEqual([publishing.id]);

      // The channels themselves stay visible (their verification is reported as
      // NOT_A_CHANNEL below), and the other tenant's bot is not this tenant's.
      const channels = (await readAs(
        dispatchSql,
        TENANT_A,
        (tx) =>
          tx`SELECT id FROM awcms_channel_accounts WHERE account_kind = 'channel'`
      )) as { id: string }[];

      expect(channels).toHaveLength(2);
    });

    test("a bot token is hidden again the moment the marker is withdrawn", async () => {
      const bot = await seedBot(TENANT_A, { authorized: true });

      await seedChannel(TENANT_A, bot);

      const visible = () =>
        readAs(
          dispatchSql,
          TENANT_A,
          (tx) => tx`SELECT id FROM awcms_channel_secrets`
        ) as Promise<unknown[]>;

      expect(await visible()).toHaveLength(1);

      const person = await seedPerson(TENANT_A);

      await inTenant(TENANT_A, (tx) =>
        setBotPublishAuthorization(tx, TENANT_A, person, bot.id, false)
      );

      expect(await visible()).toHaveLength(0);
    });

    test("neither the dispatcher nor the owner of the verification function can write the marker or widen its own view", async () => {
      const bot = await seedBot(TENANT_A, { authorized: false });

      await seedChannel(TENANT_A, bot);

      const raise = (tx: Bun.SQL) =>
        tx`UPDATE awcms_channel_accounts
         SET publish_authorized = true, publish_authorized_at = now()
         WHERE id = ${bot.id}`;

      expect(await attempt(dispatchSql, TENANT_A, raise)).toBe("42501");
      expect(await attempt(reportSql, TENANT_A, raise)).toBe("42501");
      // ...nor any other account column it could use to reach the bot...
      expect(
        await attempt(
          dispatchSql,
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${bot.id}`
        )
      ).toBe("42501");
      expect(
        await attempt(
          dispatchSql,
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_channel_accounts SET secret_id = NULL WHERE id = ${bot.id}`
        )
      ).toBe("42501");
      // ...nor insert an account of its own (a marked bot it controls).
      expect(
        await attempt(
          dispatchSql,
          TENANT_A,
          (tx) =>
            tx`INSERT INTO awcms_channel_accounts
               (tenant_id, provider, account_kind, external_id, display_name,
                auth_mode, status, publish_authorized, publish_authorized_at)
             VALUES (${TENANT_A}, 'telegram', 'bot', '9999999', 'x',
                     'bot_token', 'connected', true, now())`
        )
      ).toBe("42501");
      // The function owner may write status (its job) but never the marker's
      // instant either.
      expect(
        await attempt(
          reportSql,
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_channel_accounts SET publish_authorized_at = now() WHERE id = ${bot.id}`
        )
      ).toBe("42501");
      expect((await marker(bot.id)).on).toBe(false);
    });

    test("the verification function answers NOT_A_CHANNEL for a channel of an unauthorised bot, and an authorised one connects", async () => {
      const conversation = await seedBot(TENANT_A, { authorized: false });
      const publishing = await seedBot(TENANT_A, { authorized: true });
      const unmarkedChannel = await seedChannel(TENANT_A, conversation);
      const markedChannel = await seedChannel(TENANT_A, publishing);
      const verdict = (account: string) =>
        readAs(
          dispatchSql,
          TENANT_A,
          (tx) =>
            tx`SELECT awcms_social_report_telegram_channel_check(
               ${TENANT_A}::uuid, ${account}::uuid, 'OK') AS code`
        ).then((rows) => (rows as { code: string }[])[0]!.code);

      expect(await verdict(unmarkedChannel)).toBe("NOT_A_CHANNEL");
      expect(await verdict(markedChannel)).toBe("CONNECTED");

      const statuses = (await getAdminSql()`
      SELECT id, status, version FROM awcms_channel_accounts
      WHERE id IN (${unmarkedChannel}, ${markedChannel})
    `) as { id: string; status: string }[];

      expect(statuses.find((row) => row.id === unmarkedChannel)!.status).toBe(
        "pending"
      );
      expect(statuses.find((row) => row.id === markedChannel)!.status).toBe(
        "connected"
      );
      // And no health row was written for the refused one.
      expect(
        (
          (await getAdminSql()`
          SELECT count(*)::int AS n FROM awcms_channel_account_health
          WHERE account_id = ${unmarkedChannel}
        `) as { n: number }[]
        )[0]!.n
      ).toBe(0);
    });

    test("the verification queue lists only the channels of an authorised bot", async () => {
      const conversation = await seedBot(TENANT_A, { authorized: false });
      const publishing = await seedBot(TENANT_A, { authorized: true });

      await seedChannel(TENANT_A, conversation);

      const listed = await seedChannel(TENANT_A, publishing);
      const due = await readAs(dispatchSql, TENANT_A, (tx) =>
        publishers.listChannelsDueForVerification(tx, {
          tenantId: TENANT_A,
          limit: 50
        })
      );

      expect(due.map((entry) => entry.accountId)).toEqual([listed]);
    });

    test("the setter: raises on a connected bot, is idempotent, withdraws, and refuses a pending bot, a non-bot and an unknown id", async () => {
      const person = await seedPerson(TENANT_A);
      const pending = await seedBot(TENANT_A, { status: "pending" });
      const bot = await seedBot(TENANT_A);
      const page = (await getAdminSql()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
      VALUES (${TENANT_A}, 'facebook', 'page', '123456', 'page', 'oauth2', 'connected')
      RETURNING id
    `) as { id: string }[];
      const set = (id: string, authorized: boolean) =>
        inTenant(TENANT_A, (tx) =>
          setBotPublishAuthorization(tx, TENANT_A, person, id, authorized)
        );

      expect(await set(pending.id, true)).toEqual({
        outcome: "refused",
        code: "NOT_CONNECTED"
      });
      expect(await set(page[0]!.id, true)).toEqual({
        outcome: "refused",
        code: "NOT_A_PUBLISHING_BOT"
      });
      expect(await set(crypto.randomUUID(), true)).toEqual({
        outcome: "refused",
        code: "NOT_FOUND"
      });
      // Another tenant's bot is the same "not found".
      const foreign = await seedBot(TENANT_B);

      expect(await set(foreign.id, true)).toEqual({
        outcome: "refused",
        code: "NOT_FOUND"
      });

      const first = await set(bot.id, true);

      expect(first).toMatchObject({
        outcome: "set",
        authorized: true,
        changed: true
      });
      expect(await set(bot.id, true)).toMatchObject({
        outcome: "set",
        authorized: true,
        changed: false
      });

      const raised = await marker(bot.id);

      expect(raised.on).toBe(true);
      expect(raised.at).not.toBeNull();
      expect(await set(bot.id, false)).toMatchObject({
        outcome: "set",
        authorized: false,
        changed: true
      });
      expect((await marker(bot.id)).on).toBe(false);
      expect((await marker(bot.id)).at).toBeNull();
      // Withdrawing is allowed in any state.
      expect(await set(pending.id, false)).toMatchObject({
        outcome: "set",
        changed: false
      });
    });

    test("the database refuses a stale or forged raise, and clears the marker when the bot becomes revoked, disabled or deleted", async () => {
      const sql = getAdminSql();
      const bot = await seedBot(TENANT_A, { status: "pending" });

      // Raising on a pending bot is refused by the guard (23514).
      await expect(
        sql`UPDATE awcms_channel_accounts
          SET publish_authorized = true, publish_authorized_at = now()
          WHERE id = ${bot.id}`
      ).rejects.toMatchObject({ errno: "23514" });
      // A marker without its instant, or an instant without the marker, is refused.
      await sql`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${bot.id}`;
      await expect(
        sql`UPDATE awcms_channel_accounts SET publish_authorized = true WHERE id = ${bot.id}`
      ).rejects.toMatchObject({ errno: "23514" });
      await expect(
        sql`UPDATE awcms_channel_accounts SET publish_authorized_at = now() WHERE id = ${bot.id}`
      ).rejects.toMatchObject({ errno: "23514" });

      for (const next of ["revoked", "disabled"]) {
        await sql`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${bot.id}`;
        await sql`UPDATE awcms_channel_accounts
                SET publish_authorized = true, publish_authorized_at = now()
                WHERE id = ${bot.id}`;
        expect((await marker(bot.id)).on).toBe(true);
        await sql`UPDATE awcms_channel_accounts SET status = ${next} WHERE id = ${bot.id}`;
        expect((await marker(bot.id)).on, next).toBe(false);
      }

      // Re-enabling does NOT bring it back.
      await sql`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${bot.id}`;
      expect((await marker(bot.id)).on).toBe(false);
      await sql`UPDATE awcms_channel_accounts
              SET publish_authorized = true, publish_authorized_at = now()
              WHERE id = ${bot.id}`;
      // A degradation keeps it (the policies still need `connected`).
      await sql`UPDATE awcms_channel_accounts SET status = 'degraded' WHERE id = ${bot.id}`;
      expect((await marker(bot.id)).on).toBe(true);
      await sql`UPDATE awcms_channel_accounts SET status = 'deleted', deleted_at = now() WHERE id = ${bot.id}`;
      expect((await marker(bot.id)).on).toBe(false);
    });

    test("the application's role cannot CREATE an account already authorised to publish, whatever its shape; an unmarked insert and a superuser seed are accepted (M1)", async () => {
      const app = getRuntimeSql();

      expect(
        (
          (await readAs(
            app,
            TENANT_A,
            (tx) => tx`SELECT current_user AS u, session_user AS s`
          )) as { u: string; s: string }[]
        )[0]
      ).toEqual({ u: APP_ROLE_NAME, s: APP_ROLE_NAME });

      const create = (
        provider: string,
        kind: string,
        mode: string,
        status: string,
        marked: boolean
      ) =>
        attempt(
          app,
          TENANT_A,
          (tx) =>
            tx`INSERT INTO awcms_channel_accounts
                 (tenant_id, provider, account_kind, external_id, display_name,
                  auth_mode, status, publish_authorized, publish_authorized_at)
               VALUES (${TENANT_A}, ${provider}, ${kind},
                       ${`ins-${crypto.randomUUID()}`}, 'x', ${mode}, ${status},
                       ${marked}, ${marked ? new Date() : null})`
        );

      // The shapes the UPDATE guard would also refuse (a pending bot, a Page of
      // another provider) AND the one it would accept (a connected Telegram
      // bot): none may be CREATED marked by the application's role.
      for (const [provider, kind, mode, status] of [
        ["telegram", "bot", "bot_token", "pending"],
        ["telegram", "bot", "bot_token", "connected"],
        ["facebook", "page", "oauth2", "connected"]
      ] as const) {
        expect(
          await create(provider, kind, mode, status, true),
          `${provider}/${kind}/${status}`
        ).toBe("23514");
      }

      // The controls: unmarked is the normal way an account is born, and a
      // superuser (the readiness probes' seed, an operator) may seed a marked row.
      expect(
        await create("telegram", "bot", "bot_token", "pending", false)
      ).toBe("allowed");
      await seedBot(TENANT_A, { authorized: true });
    });

    test("the database clears the marker whenever the credential REFERENCE changes (swapped, cleared), whoever wrote it; an unrelated update keeps it (L3)", async () => {
      const sql = getAdminSql();
      const bot = await seedBot(TENANT_A, { authorized: true });
      const other = await inTenant(TENANT_A, (tx) =>
        store.put(tx, {
          tenantId: TENANT_A,
          purpose: "bot_token",
          plaintext: "7120888888:AAH-swapped-in-token-0123456789",
          createdBy: null
        })
      );
      const raise = () =>
        sql`UPDATE awcms_channel_accounts
            SET publish_authorized = true, publish_authorized_at = now()
            WHERE id = ${bot.id}`;

      await sql`UPDATE awcms_channel_accounts SET display_name = 'renamed' WHERE id = ${bot.id}`;
      expect((await marker(bot.id)).on).toBe(true);

      await sql`UPDATE awcms_channel_accounts SET secret_id = ${other.secretId} WHERE id = ${bot.id}`;

      const swapped = await marker(bot.id);

      expect(swapped.on).toBe(false);
      expect(swapped.at).toBeNull();

      await raise();
      expect((await marker(bot.id)).on).toBe(true);
      await sql`UPDATE awcms_channel_accounts SET secret_id = NULL WHERE id = ${bot.id}`;
      expect((await marker(bot.id)).on).toBe(false);
    });

    test("replacing the bot's credential withdraws the marker: a swapped-in token never inherits the authorisation", async () => {
      const person = await seedPerson(TENANT_A);
      const bot = await seedBot(TENANT_A, { authorized: true });
      const result = await inTenant(TENANT_A, (tx) =>
        writeAccountCredential(
          tx,
          store,
          TENANT_A,
          person,
          bot.id,
          "7120999999:AAH-another-bot-token-0123456789"
        )
      );

      expect(result).toMatchObject({
        outcome: "written",
        replaced: true,
        publishAuthorizationCleared: true
      });
      expect((await marker(bot.id)).on).toBe(false);
    });

    test("registering a channel under a bot nobody authorised is refused; once authorised it is created", async () => {
      const person = await seedPerson(TENANT_A);
      const bot = await seedBot(TENANT_A);
      const register = () =>
        inTenant(TENANT_A, (tx) =>
          createAccount(tx, TENANT_A, person, {
            provider: "telegram",
            accountKind: "channel",
            authMode: "bot_token",
            externalId: "-1001234567890",
            displayName: "Channel",
            businessScope: null,
            connectionId: null,
            parentAccountId: bot.id
          })
        );

      expect(await register()).toEqual({
        outcome: "refused",
        code: "PARENT_NOT_PUBLISH_AUTHORIZED"
      });
      expect(
        (
          (await getAdminSql()`
          SELECT count(*)::int AS n FROM awcms_channel_accounts
          WHERE account_kind = 'channel'
        `) as { n: number }[]
        )[0]!.n
      ).toBe(0);

      await inTenant(TENANT_A, (tx) =>
        setBotPublishAuthorization(tx, TENANT_A, person, bot.id, true)
      );

      expect(await register()).toMatchObject({ outcome: "created" });
    });

    test("a channel of a bot that lost the marker is not a publisher, at enqueue and at the dispatcher", async () => {
      const bot = await seedBot(TENANT_A, { authorized: true });
      const channel = await seedChannel(TENANT_A, bot, "connected");

      await getAdminSql()`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${TENANT_A}, ${channel}, 'publish', 'granted', 'scope_list_hash',
              'sha256:fixture', 1, now())
    `;

      const asApp = () =>
        inTenant(TENANT_A, (tx) =>
          publishers.resolvePublisher(tx, {
            tenantId: TENANT_A,
            accountId: channel
          })
        );
      const asDispatcher = () =>
        readAs(dispatchSql, TENANT_A, (tx) =>
          publishers.resolvePublisher(tx, {
            tenantId: TENANT_A,
            accountId: channel
          })
        );

      expect(await asApp()).toMatchObject({ usable: true });
      expect(await asDispatcher()).toMatchObject({ usable: true });

      await getAdminSql()`
      UPDATE awcms_channel_accounts
      SET publish_authorized = false, publish_authorized_at = NULL
      WHERE id = ${bot.id}
    `;

      expect(await asApp()).toEqual({
        usable: false,
        reason: "CONTAINER_BINDING_INVALID"
      });
      expect(await asDispatcher()).toEqual({
        usable: false,
        reason: "CONTAINER_BINDING_INVALID"
      });
    });

    describe("security:readiness goes RED when a new control is widened, and GREEN when it is restored", () => {
      test("readiness and the probes pass on the migrated database", async () => {
        expect((await grantsCheck()).status).toBe("pass");
        expect(
          (await probeCheck(probeSocialDispatchSecretVisibility)()).status
        ).toBe("pass");
        expect(
          (await probeCheck(probeSocialTelegramChannelCheck)()).status
        ).toBe("pass");
        expect(
          (await probeCheck(probeChannelAccountsAccessGuards)()).status
        ).toBe("pass");
        expect(
          (await probeCheck(async (db) => pinChannelAccountsAccessGuards(db))())
            .status
        ).toBe("pass");
      });

      const secretMutations: [string, (s: string) => string][] = [
        [
          "the marker correlation removed",
          (s) =>
            s.replace(
              "          AND b.publish_authorized\n",
              "          AND true\n"
            )
        ],
        [
          "`true OR` on the marker",
          (s) =>
            s.replace(
              "          AND b.publish_authorized\n",
              "          AND (b.publish_authorized OR true)\n"
            )
        ],
        [
          "the bot status loosened",
          (s) =>
            s.replace("AND b.status = 'connected'", "AND b.status <> 'revoked'")
        ]
      ];

      // The secret policy and the account policy are TWO independent layers that
      // both test the marker: the secret policy's subquery reads the bot row AS the
      // dispatcher, so a bot the account policy hides is hidden from it too. A
      // mutation of ONE layer is therefore masked behaviourally by the other, and
      // is caught by the exact pin; the behavioural probe goes red when the layers
      // are relaxed together (below) or when a condition no other layer repeats
      // (the bot status) is loosened.
      const ACCOUNT_RELAXED = (s: string) =>
        s.replace("      AND publish_authorized\n", "      AND true\n");

      for (const [label, widen] of secretMutations) {
        test(`the secret policy with ${label} FAILS the pin`, async () => {
          const original = await statement(
            `CREATE POLICY ${SECRETS_POLICY}\n`,
            "\n  );",
            SECRETS_POLICY_MIGRATION
          );
          const mutated = widen(original);

          expect(mutated).not.toBe(original);

          const drop = `DROP POLICY IF EXISTS ${SECRETS_POLICY} ON awcms_channel_secrets;`;
          const outcome = await around(
            `${drop} ${mutated}`,
            `${drop} ${original}`,
            grantsCheck
          );

          expect(outcome.broken.status, label).toBe("fail");
          expect(outcome.broken.evidence).toContain(SECRETS_POLICY);
          expect(outcome.restored).toBe("pass");
        });
      }

      for (const [label, widen] of secretMutations) {
        test(`the secret policy with ${label} FAILS the behavioural probe once the account policy's marker test is relaxed too, or on its own for the status`, async () => {
          const secretOriginal = await statement(
            `CREATE POLICY ${SECRETS_POLICY}\n`,
            "\n  );",
            SECRETS_POLICY_MIGRATION
          );
          const accountOriginal = await statement(
            `CREATE POLICY ${ACCOUNTS_POLICY}\n`,
            "\n  );"
          );
          const secretMutated = widen(secretOriginal);
          const bothLayers = !label.includes("status");
          const dropSecrets = `DROP POLICY IF EXISTS ${SECRETS_POLICY} ON awcms_channel_secrets;`;
          const dropAccounts = `DROP POLICY IF EXISTS ${ACCOUNTS_POLICY} ON awcms_channel_accounts;`;
          const outcome = await around(
            `${dropSecrets} ${secretMutated} ${
              bothLayers
                ? `${dropAccounts} ${ACCOUNT_RELAXED(accountOriginal)}`
                : ""
            }`,
            `${dropSecrets} ${secretOriginal} ${dropAccounts} ${accountOriginal}`,
            probeCheck(probeSocialDispatchSecretVisibility)
          );

          expect(outcome.broken.status, label).toBe("fail");
          expect(outcome.broken.evidence).toContain(
            "awcms_social_dispatch saw"
          );
          expect(outcome.restored).toBe("pass");
        });
      }

      const accountMutations: [string, (s: string) => string][] = [
        [
          "the marker correlation removed",
          (s) => s.replace("      AND publish_authorized\n", "      AND true\n")
        ],
        [
          "`true OR` on the bot branch",
          (s) =>
            s.replace(
              "      AND publish_authorized\n",
              "      AND (publish_authorized OR true)\n"
            )
        ],
        [
          "the bot kind test dropped (every Telegram kind)",
          (s) =>
            s.replace("      AND account_kind = 'bot'\n", "      AND true\n")
        ]
      ];

      for (const [label, widen] of accountMutations) {
        test(`the account policy with ${label} FAILS the pin`, async () => {
          const original = await statement(
            `CREATE POLICY ${ACCOUNTS_POLICY}\n`,
            "\n  );"
          );
          const mutated = widen(original);

          expect(mutated).not.toBe(original);

          const drop = `DROP POLICY IF EXISTS ${ACCOUNTS_POLICY} ON awcms_channel_accounts;`;
          const outcome = await around(
            `${drop} ${mutated}`,
            `${drop} ${original}`,
            grantsCheck
          );

          expect(outcome.broken.status, label).toBe("fail");
          expect(outcome.broken.evidence).toContain(ACCOUNTS_POLICY);
          expect(outcome.restored).toBe("pass");
        });
      }

      test("the account policy without the marker FAILS the behavioural probe (the role would see the conversation bot's row)", async () => {
        const original = await statement(
          `CREATE POLICY ${ACCOUNTS_POLICY}\n`,
          "\n  );"
        );
        const mutated = original.replace(
          "      AND publish_authorized\n",
          "      AND true\n"
        );
        const drop = `DROP POLICY IF EXISTS ${ACCOUNTS_POLICY} ON awcms_channel_accounts;`;
        const outcome = await around(
          `${drop} ${mutated}`,
          `${drop} ${original}`,
          probeCheck(probeSocialTelegramChannelCheck)
        );

        expect(outcome.broken.status).toBe("fail");
        expect(outcome.broken.evidence).toContain(
          "does not see exactly the authorised bot"
        );
        expect(outcome.restored).toBe("pass");
      });

      test("the verification function with the marker join removed FAILS the pin AND the behavioural probe", async () => {
        const original = await statement(
          `CREATE OR REPLACE FUNCTION ${VERDICT_FN}(`,
          "$function$;"
        );
        const mutated = original.replace("   AND b.publish_authorized\n", "");

        expect(mutated).not.toBe(original);

        const byPin = await around(mutated, original, grantsCheck);

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.broken.evidence).toContain(VERDICT_FN);
        expect(byPin.restored).toBe("pass");

        const byProbe = await around(
          mutated,
          original,
          probeCheck(probeSocialTelegramChannelCheck)
        );

        expect(byProbe.broken.status).toBe("fail");
        expect(byProbe.broken.evidence).toContain(VERDICT_FN);
        expect(byProbe.restored).toBe("pass");
      });

      for (const role of [DISPATCH, REPORT]) {
        test(`a write grant on the marker to ${role} FAILS readiness`, async () => {
          const outcome = await around(
            `GRANT UPDATE (publish_authorized, publish_authorized_at) ON awcms_channel_accounts TO ${role}`,
            `REVOKE UPDATE (publish_authorized, publish_authorized_at) ON awcms_channel_accounts FROM ${role}`,
            grantsCheck
          );

          expect(outcome.broken.status).toBe("fail");
          expect(outcome.restored).toBe("pass");
        });
      }

      test("a dropped guard trigger FAILS the pin; a guard that no longer clears FAILS the behavioural probe", async () => {
        const original = await statement(
          "CREATE OR REPLACE FUNCTION awcms_channel_accounts_publish_authorization_guard()",
          "$function$;",
          SCHEMA_MIGRATION
        );
        const dropTrigger = await around(
          "DROP TRIGGER awcms_channel_accounts_publish_authorization_guard ON awcms_channel_accounts",
          CREATE_GUARD_TRIGGER,
          probeCheck(async (db) => pinChannelAccountsAccessGuards(db))
        );

        expect(dropTrigger.broken.status).toBe("fail");
        expect(dropTrigger.broken.evidence).toContain(
          "awcms_channel_accounts_publish_authorization_guard"
        );
        expect(dropTrigger.restored).toBe("pass");

        const noClear = original.replace(
          "    NEW.publish_authorized := false;\n    NEW.publish_authorized_at := NULL;\n",
          "    NULL;\n"
        );

        expect(noClear).not.toBe(original);

        const byPin = await around(
          noClear,
          original,
          probeCheck(async (db) => pinChannelAccountsAccessGuards(db))
        );

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.restored).toBe("pass");

        const byProbe = await around(
          noClear,
          original,
          probeCheck(probeChannelAccountsAccessGuards)
        );

        expect(byProbe.broken.status).toBe("fail");
        expect(byProbe.broken.evidence).toContain("publish authorisation");
        expect(byProbe.restored).toBe("pass");
      });

      const guardSource = () =>
        statement(
          `CREATE OR REPLACE FUNCTION ${GUARD_FN}()`,
          "$function$;",
          SCHEMA_MIGRATION
        );
      const pinCheck = probeCheck(async (db) =>
        pinChannelAccountsAccessGuards(db)
      );
      const behaviourCheck = probeCheck(probeChannelAccountsAccessGuards);

      test("a guard trigger that no longer fires on INSERT FAILS the pin and the behavioural probe (M1)", async () => {
        const dropTrigger = `DROP TRIGGER ${GUARD_FN} ON awcms_channel_accounts`;
        const updateOnly = `${dropTrigger}; CREATE TRIGGER ${GUARD_FN} BEFORE UPDATE ON awcms_channel_accounts FOR EACH ROW EXECUTE FUNCTION ${GUARD_FN}()`;
        const restore = `${dropTrigger}; ${CREATE_GUARD_TRIGGER}`;
        const byPin = await around(updateOnly, restore, pinCheck);

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.broken.evidence).toContain(GUARD_FN);
        expect(byPin.broken.evidence).toContain("fires on other events");
        expect(byPin.restored).toBe("pass");

        const byProbe = await around(updateOnly, restore, behaviourCheck);

        expect(byProbe.broken.status).toBe("fail");
        expect(byProbe.broken.evidence).toContain(
          "created already authorised to publish"
        );
        expect(byProbe.restored).toBe("pass");
      });

      test("a guard function without its INSERT refusal FAILS the pin and the behavioural probe (M1)", async () => {
        const original = await guardSource();
        const mutated = original.replace(
          "RAISE EXCEPTION 'a channel account is never created already authorised to publish'\n        USING ERRCODE = '23514';",
          "NULL;"
        );

        expect(mutated).not.toBe(original);

        const byPin = await around(mutated, original, pinCheck);

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.restored).toBe("pass");

        const byProbe = await around(mutated, original, behaviourCheck);

        expect(byProbe.broken.status).toBe("fail");
        expect(byProbe.broken.evidence).toContain(
          "created already authorised to publish"
        );
        expect(byProbe.restored).toBe("pass");
      });

      test("a guard function that refuses the superuser's seed too FAILS the pin (the readiness probes could no longer seed their negative rows)", async () => {
        const original = await guardSource();
        const mutated = original.replace(
          /IF NEW\.publish_authorized\s+AND NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_roles r WHERE r\.rolname = current_user AND r\.rolsuper\) THEN/,
          "IF NEW.publish_authorized THEN"
        );

        expect(mutated).not.toBe(original);

        const byPin = await around(mutated, original, pinCheck);

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.restored).toBe("pass");
      });

      test("a guard function that leaves the marker when the credential reference changes FAILS the pin and the behavioural probe (L3)", async () => {
        const original = await guardSource();
        const mutated = original.replace(
          "AND NEW.secret_id IS DISTINCT FROM OLD.secret_id",
          "AND false"
        );

        expect(mutated).not.toBe(original);

        const byPin = await around(mutated, original, pinCheck);

        expect(byPin.broken.status).toBe("fail");
        expect(byPin.restored).toBe("pass");

        const byProbe = await around(mutated, original, behaviourCheck);

        expect(byProbe.broken.status).toBe("fail");
        expect(byProbe.broken.evidence).toContain("credential");
        expect(byProbe.restored).toBe("pass");
      });

      test("an open default FAILS the pin", async () => {
        const outcome = await around(
          "ALTER TABLE awcms_channel_accounts ALTER COLUMN publish_authorized SET DEFAULT true",
          "ALTER TABLE awcms_channel_accounts ALTER COLUMN publish_authorized SET DEFAULT false",
          probeCheck(async (db) => pinChannelAccountsAccessGuards(db))
        );

        expect(outcome.broken.status).toBe("fail");
        expect(outcome.broken.evidence).toContain("defaults to true");
        expect(outcome.restored).toBe("pass");
      });
    });
  }
);
