/**
 * Query and plan budget for the `email.delivery.progress` reads (Issue #1597,
 * audit M-1). Every open stream runs the counts every tick, so their cost is
 * multiplied by the connection count: it must follow the cap, not the queue.
 *
 * ## What is measured
 *
 * - **One statement** per read (`readEmailCounts`, `readEmailHead`,
 *   `readEmailChangesSince`) over a fixture far larger than the cap.
 * - **The cap:** a status holding more rows than `EMAIL_PROGRESS_COUNT_CAP`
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
  readEmailChangesSince,
  readEmailCounts,
  readEmailHead,
  EMAIL_PROGRESS_COUNT_CAP,
  EMAIL_PROGRESS_STATUSES,
  zeroEmailCursor
} from "../../src/modules/email/application/email-delivery-progress";

const TENANT = "f1597000-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1597000-0000-4000-8000-000000000002";

// 'sent' is several times the cap; 'queued' is small and exact; 'failed' is
// only out of window; the other tenant is large and must never be counted.
const SENT_IN_WINDOW = 3 * EMAIL_PROGRESS_COUNT_CAP;
const QUEUED_IN_WINDOW = 500;
const FAILED_OUT_OF_WINDOW = 2_000;
const OTHER_TENANT_ROWS = 15_000;
const ONE_STATEMENT = 1;

async function seedTenant(tenant: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${code}, ${`Budget ${code}`})
  `;
}

async function insertMessages(
  tenant: string,
  status: string,
  rows: number,
  ageDays: number
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_email_messages
      (tenant_id, category, status, to_address, to_address_hash,
       to_address_masked, subject, created_at, updated_at)
    SELECT ${tenant}, 'it1597.notice', ${status}, 'u' || g || '@budget.example',
           'k1:budget-' || g, 'u****', 'x',
           now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second'),
           now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second')
    FROM generate_series(1, ${rows}) AS g
  `;
}

async function seed(): Promise<void> {
  await seedTenant(TENANT, "em-budget");
  await seedTenant(OTHER_TENANT, "em-budget-2");

  await insertMessages(TENANT, "sent", SENT_IN_WINDOW, 1);
  await insertMessages(TENANT, "queued", QUEUED_IN_WINDOW, 1);
  await insertMessages(TENANT, "failed", FAILED_OUT_OF_WINDOW, 30);
  await insertMessages(OTHER_TENANT, "sent", OTHER_TENANT_ROWS, 1);
  await getAdminSql()`VACUUM ANALYZE awcms_email_messages`;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("email progress reads: query and plan budget (#1597 M-1)", () => {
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
      countQueries(tx, (counting) => readEmailCounts(counting, TENANT))
    );

    expect(counts.queries).toBe(ONE_STATEMENT);
    expect(counts.result.sent).toBe(EMAIL_PROGRESS_COUNT_CAP);
    expect(counts.result.queued).toBe(QUEUED_IN_WINDOW);
    // Older than the window: not counted at all.
    expect(counts.result.failed).toBe(0);
    for (const status of EMAIL_PROGRESS_STATUSES) {
      expect(counts.result[status]).toBeLessThanOrEqual(
        EMAIL_PROGRESS_COUNT_CAP
      );
    }

    const head = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) => readEmailHead(counting, TENANT))
    );

    expect(head.queries).toBe(ONE_STATEMENT);

    const changes = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) =>
        readEmailChangesSince(counting, TENANT, zeroEmailCursor(), 50)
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
              WHERE indexrelname = 'awcms_email_messages_progress_status_idx'
            )::int AS status_index_scans,
            (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
              WHERE indexrelname = 'awcms_email_messages_progress_status_idx'
            )::bigint AS status_index_reads,
            (SELECT seq_scan FROM pg_stat_user_tables
              WHERE relname = 'awcms_email_messages')::int AS seq_scans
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
        await readEmailCounts(tx, TENANT);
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
        EMAIL_PROGRESS_STATUSES.length * EMAIL_PROGRESS_COUNT_CAP
      );
      expect(reads).toBeLessThan(SENT_IN_WINDOW);
    } finally {
      connection.release();
    }
  });
});
