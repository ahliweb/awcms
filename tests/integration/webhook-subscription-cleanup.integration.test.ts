/**
 * `sql/1140` (Issue #2395): webhook subscriptions of accounts that were revoked
 * with their connection are ended and their signing secrets deleted.
 *
 * The migration is run again from its file, as a table owner that is neither a
 * superuser nor BYPASSRLS, so FORCE RLS has to be handled by the file itself.
 * Everything, including the owner change, is rolled back.
 *
 * Gated on `DATABASE_URL`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const MIGRATION = readFileSync(
  "sql/1140_awcms_end_webhook_subscriptions_of_revoked_accounts.sql",
  "utf8"
);
const TENANT = "a2395000-0000-4000-8000-00000000000a";
const TABLES = [
  "awcms_channel_accounts",
  "awcms_channel_secrets",
  "awcms_channel_webhook_subscriptions",
  "awcms_channel_webhook_subscription_accounts"
];

class Rollback extends Error {}

async function account(
  tx: Bun.SQL,
  externalId: string,
  status: "connected" | "revoked"
): Promise<string> {
  const rows = (await tx`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, revoked_at)
    VALUES (${TENANT}, 'facebook', 'page', ${externalId}, ${externalId},
            'api_token', ${status},
            ${status === "revoked" ? new Date() : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function subscription(
  tx: Bun.SQL,
  accountId: string,
  label: string
): Promise<{ id: string; secretId: string }> {
  const secretId = crypto.randomUUID();

  await tx`
    INSERT INTO awcms_channel_secrets
      (id, tenant_id, purpose, ciphertext, key_id)
    VALUES (${secretId}, ${TENANT}, 'webhook_signing_secret',
            'v2:k1:AAAA:BBBB:CCCC', 'k1')
  `;
  const rows = (await tx`
    INSERT INTO awcms_channel_webhook_subscriptions
      (tenant_id, account_id, provider, callback_token_hash,
       verification_mode, signing_secret_id, status)
    VALUES (${TENANT}, ${accountId}, 'facebook',
            ${`sha256:${new Bun.CryptoHasher("sha256").update(label).digest("hex")}`},
            'hmac_signature', ${secretId}, 'active')
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, secretId };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("sql/1140: webhook subscriptions of revoked accounts", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    await resetDatabase();
  }, 60_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60_000);

  test("ends what served only revoked accounts, deletes its secret, and a second run changes nothing", async () => {
    const sql = getAdminSql();

    await sql
      .begin(async (transaction) => {
        const tx = transaction as unknown as Bun.SQL;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${TENANT}, 'sub-2395', 'sub-2395')
        `;
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;

        const revoked = await account(tx, "p-1", "revoked");
        const live = await account(tx, "p-2", "connected");
        const shared = await account(tx, "p-3", "connected");
        const stale = await subscription(tx, revoked, "stale");
        const running = await subscription(tx, live, "running");
        // App-level: created for an account that is revoked, still covering another.
        const stillServing = await subscription(tx, revoked, "still-serving");

        await tx`
          INSERT INTO awcms_channel_webhook_subscription_accounts
            (tenant_id, account_id, subscription_id)
          VALUES (${TENANT}, ${shared}, ${stillServing.id})
        `;

        // The secrets' deferred trigger fires here, not under the ALTERs below.
        await tx.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
        await tx.unsafe("CREATE ROLE zz_t2395_owner NOLOGIN NOBYPASSRLS");
        await tx.unsafe("GRANT ALL ON SCHEMA public TO zz_t2395_owner");
        for (const table of TABLES) {
          await tx.unsafe(`ALTER TABLE ${table} OWNER TO zz_t2395_owner`);
        }
        // As a migration runs: no tenant context.
        await tx`SELECT set_config('app.current_tenant_id', '', true)`;
        await tx.unsafe("SET LOCAL ROLE zz_t2395_owner");
        await tx.unsafe(MIGRATION);

        const state = () => tx`
          SELECT s.id, s.status, s.signing_secret_id,
                 (SELECT count(*)::int FROM awcms_channel_secrets k
                   WHERE k.id = ANY (${tx.array(
                     [stale.secretId, running.secretId, stillServing.secretId],
                     "UUID"
                   )})) AS secrets,
                 s.updated_at
          FROM awcms_channel_webhook_subscriptions s
          ORDER BY s.id
        `;

        await tx.unsafe("RESET ROLE");
        const after = (await state()) as {
          id: string;
          status: string;
          signing_secret_id: string | null;
          secrets: number;
          updated_at: Date;
        }[];
        const of = (id: string) => after.find((each) => each.id === id)!;

        expect(of(stale.id)).toMatchObject({
          status: "revoked",
          signing_secret_id: null
        });
        expect(of(running.id)).toMatchObject({
          status: "active",
          signing_secret_id: running.secretId
        });
        expect(of(stillServing.id)).toMatchObject({
          status: "active",
          signing_secret_id: stillServing.secretId
        });
        expect(after[0]!.secrets).toBe(2);

        const forced = (await tx`
          SELECT count(*)::int AS forced FROM pg_class
          WHERE relname = ANY (${tx.array(TABLES, "TEXT")})
            AND relforcerowsecurity
        `) as { forced: number }[];

        expect(forced[0]!.forced).toBe(TABLES.length);

        await tx.unsafe("SET LOCAL ROLE zz_t2395_owner");
        await tx.unsafe(MIGRATION);
        await tx.unsafe("RESET ROLE");
        expect(await state()).toEqual(after);

        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
  });
});
