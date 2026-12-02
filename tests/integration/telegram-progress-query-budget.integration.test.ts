/**
 * Query and plan budget for the `telegram.delivery.progress` reads (Issue #1597,
 * audit M-1). Every open stream runs the counts every tick, so their cost is
 * multiplied by the connection count: it must follow the cap, not the queue.
 *
 * ## What is measured
 *
 * - **One statement** per read (`readTelegramCounts`, `readTelegramHead`,
 *   `readTelegramChangesSince`) over a fixture far larger than the cap.
 * - **The cap:** a status holding more rows than `TELEGRAM_PROGRESS_COUNT_CAP`
 *   is reported AT the cap ("at least"); smaller statuses are exact; rows older
 *   than the window and rows of another tenant are not counted.
 * - **The plan, of the statement the stream really runs:** the real function
 *   runs with its values bound as the stream binds them, on one reserved
 *   connection, and the statistics collector says what it did: the
 *   `(tenant_id, status, created_at)` index was scanned, the table was NOT
 *   sequentially scanned, and the number of index entries READ stayed within
 *   `statuses x cap` although the tenant holds several times that.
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
import { countQueries } from "./query-budget";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  readTelegramChangesSince,
  readTelegramCounts,
  readTelegramHead,
  TELEGRAM_PROGRESS_COUNT_CAP,
  zeroTelegramCursor
} from "../../src/modules/telegram-delivery/application/telegram-delivery-progress";
import { TELEGRAM_MESSAGE_STATUSES } from "../../src/modules/telegram-delivery/domain/telegram-constants";

const TENANT = "f1597000-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1597000-0000-4000-8000-000000000002";

// 'sent' is several times the cap; 'queued' is small and exact; 'failed' is
// only out of window; the other tenant is large and must never be counted.
const SENT_IN_WINDOW = 3 * TELEGRAM_PROGRESS_COUNT_CAP;
const QUEUED_IN_WINDOW = 500;
const FAILED_OUT_OF_WINDOW = 2_000;
const OTHER_TENANT_ROWS = 15_000;
const ONE_STATEMENT = 1;

async function seedTenant(
  tenant: string,
  code: string
): Promise<{
  principal: string;
  binding: string;
}> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${code}, ${`Budget ${code}`})
  `;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', 'Budget User') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${code}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const binding = (await admin`
    INSERT INTO awcms_telegram_bindings
      (tenant_id, principal_id, status, chat_ciphertext, chat_hash, hash_key_id,
       chat_masked, revoked_at, revoke_cause)
    VALUES (${tenant}, ${user[0]!.id}, 'revoked', NULL, ${`k1:${code}`}, 'k1',
            'b****', now(), 'admin')
    RETURNING id
  `) as { id: string }[];

  return { principal: user[0]!.id, binding: binding[0]!.id };
}

async function insertMessages(
  tenant: string,
  who: { principal: string; binding: string },
  status: string,
  rows: number,
  ageDays: number
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_telegram_messages
      (tenant_id, idempotency_key, template_key, principal_id, binding_id, body,
       status, expires_at, created_at, updated_at)
    SELECT ${tenant}, ${`${status}-${ageDays}-`} || g, 'it1597.notice',
           ${who.principal}, ${who.binding}, 'x', ${status},
           now() + interval '1 day',
           now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second'),
           now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second')
    FROM generate_series(1, ${rows}) AS g
  `;
}

async function seed(): Promise<void> {
  const mine = await seedTenant(TENANT, "tg-budget");
  const other = await seedTenant(OTHER_TENANT, "tg-budget-2");

  await insertMessages(TENANT, mine, "sent", SENT_IN_WINDOW, 1);
  await insertMessages(TENANT, mine, "queued", QUEUED_IN_WINDOW, 1);
  await insertMessages(TENANT, mine, "failed", FAILED_OUT_OF_WINDOW, 30);
  await insertMessages(OTHER_TENANT, other, "sent", OTHER_TENANT_ROWS, 1);
  await getAdminSql()`VACUUM ANALYZE awcms_telegram_messages`;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("telegram progress reads: query and plan budget (#1597 M-1)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seed();
  });

  test("each read is one statement; counts are capped per status, exact below the cap, window- and tenant-bounded", async () => {
    const runtime = getRuntimeSql();
    const counts = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) => readTelegramCounts(counting, TENANT))
    );

    expect(counts.queries).toBe(ONE_STATEMENT);
    expect(counts.result.sent).toBe(TELEGRAM_PROGRESS_COUNT_CAP);
    expect(counts.result.queued).toBe(QUEUED_IN_WINDOW);
    // Older than the window: not counted at all.
    expect(counts.result.failed).toBe(0);
    for (const status of TELEGRAM_MESSAGE_STATUSES) {
      expect(counts.result[status]).toBeLessThanOrEqual(
        TELEGRAM_PROGRESS_COUNT_CAP
      );
    }

    const head = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) => readTelegramHead(counting, TENANT))
    );

    expect(head.queries).toBe(ONE_STATEMENT);

    const changes = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) =>
        readTelegramChangesSince(counting, TENANT, zeroTelegramCursor(), 50)
      )
    );

    expect(changes.queries).toBe(ONE_STATEMENT);
    expect(changes.result.items).toHaveLength(50);
    expect(changes.result.more).toBe(true);
  });

  test("the real counts statement, bound as the stream binds it, uses the status index, never scans the table, and reads at most statuses x cap entries", async () => {
    const admin = getAdminSql();
    const connection = await admin.reserve();

    try {
      const stats = async () => {
        await connection`SELECT pg_stat_clear_snapshot()`;
        const rows = (await connection`
          SELECT
            (SELECT coalesce(sum(idx_scan), 0) FROM pg_stat_user_indexes
              WHERE indexrelname = 'awcms_telegram_messages_progress_status_idx'
            )::int AS status_index_scans,
            (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
              WHERE indexrelname = 'awcms_telegram_messages_progress_status_idx'
            )::bigint AS status_index_reads,
            (SELECT seq_scan FROM pg_stat_user_tables
              WHERE relname = 'awcms_telegram_messages')::int AS seq_scans
        `) as {
          status_index_scans: number;
          status_index_reads: string | number;
          seq_scans: number;
        }[];

        return rows[0]!;
      };

      await connection`SELECT pg_stat_force_next_flush()`;
      const before = await stats();

      await connection.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        await readTelegramCounts(tx, TENANT);
      });

      await connection`SELECT pg_stat_force_next_flush()`;
      const after = await stats();
      const reads =
        Number(after.status_index_reads) - Number(before.status_index_reads);

      // At least one scan per status that has rows in the window.
      expect(
        after.status_index_scans - before.status_index_scans
      ).toBeGreaterThanOrEqual(2);
      expect(after.seq_scans - before.seq_scans).toBe(0);
      // The tenant holds 3x the cap of `sent` alone; an unbounded count would
      // read all of it. The bounded one reads at most the cap per status.
      expect(reads).toBeLessThanOrEqual(
        TELEGRAM_MESSAGE_STATUSES.length * TELEGRAM_PROGRESS_COUNT_CAP
      );
      expect(reads).toBeLessThan(SENT_IN_WINDOW);
    } finally {
      connection.release();
    }
  });
});
