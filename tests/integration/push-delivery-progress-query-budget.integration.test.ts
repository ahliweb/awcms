/**
 * Query and plan budget for the `push.delivery.progress` reads (Issue #1597,
 * security audit M-1). Every open stream runs these every tick, and a push
 * fan-out puts a very large number of one tenant's rows inside the counting
 * window, so the cost of a tick must not grow with the burst.
 *
 * - **Query budget:** `readPushCounts`, `readPushHead` and
 *   `readPushChangesSince` are ONE statement each.
 * - **Cap:** over a status with more rows than `PUSH_PROGRESS_COUNT_CAP`, the
 *   count is exactly the cap ("at least"); below it, exact; older rows are
 *   outside the window.
 * - **Plan, of the statement the stream really runs:** the real function runs
 *   with its values bound as the stream binds them, on one reserved connection,
 *   and the statistics collector says what it did: the window index was
 *   scanned, the table was NOT sequentially scanned, and the number of index
 *   entries read stays near `statuses x cap`, not near the burst size.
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
  PUSH_PROGRESS_COUNT_CAP,
  readPushChangesSince,
  readPushCounts,
  readPushHead,
  zeroPushCursor
} from "../../src/modules/push-delivery/application/push-delivery-progress";

const TENANT = "f1597000-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1597000-0000-4000-8000-000000000002";
const USER_ID = "f1597000-0000-4000-8000-0000000000a1";
const SUB_ID = "f1597000-0000-4000-8000-0000000000b1";

/** In-window rows: 'sent' dominates (a fan-out), the rest are small. */
const SENT = 60_000;
const QUEUED = 400;
const FAILED = 50;
const OUT_OF_WINDOW = 5_000;
const OTHER_TENANT_ROWS = 20_000;

async function seed(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT, "pg-budget"],
    [OTHER_TENANT, "pg-budget-2"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }

  const identity = (await admin`
    WITH p AS (
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT}, 'person', 'Budget') RETURNING id
    ), i AS (
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${TENANT}, id, 'budget@example.com', 'x' FROM p RETURNING id
    )
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    SELECT ${USER_ID}, ${TENANT}, id FROM i RETURNING id
  `) as { id: string }[];

  expect(identity).toHaveLength(1);

  await admin`
    INSERT INTO awcms_push_subscriptions
      (id, tenant_id, tenant_user_id, transport, endpoint, endpoint_hash, endpoint_masked)
    VALUES (${SUB_ID}, ${TENANT}, ${USER_ID}, 'fcm', 'tok', 'k1:h', 't***')
  `;

  const insert = async (
    tenant: string,
    status: string,
    rows: number,
    ageDays: number
  ) => {
    await admin`
      INSERT INTO awcms_push_messages
        (tenant_id, category, subscription_id, recipient_tenant_user_id,
         status, title, body, created_at, updated_at)
      SELECT ${tenant}, 'it.budget', ${SUB_ID}, ${USER_ID}, ${status}, 't', 'b',
             now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second'),
             now() - make_interval(days => ${ageDays}::int) - (g * interval '1 second')
      FROM generate_series(1, ${rows}) AS g
    `;
  };

  // FK: the other tenant's rows need their own subscription.
  const otherSub = "f1597000-0000-4000-8000-0000000000b2";
  const otherUser = "f1597000-0000-4000-8000-0000000000a2";

  await admin`
    WITH p AS (
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${OTHER_TENANT}, 'person', 'Other') RETURNING id
    ), i AS (
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${OTHER_TENANT}, id, 'other@example.com', 'x' FROM p RETURNING id
    )
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    SELECT ${otherUser}, ${OTHER_TENANT}, id FROM i
  `;
  await admin`
    INSERT INTO awcms_push_subscriptions
      (id, tenant_id, tenant_user_id, transport, endpoint, endpoint_hash, endpoint_masked)
    VALUES (${otherSub}, ${OTHER_TENANT}, ${otherUser}, 'fcm', 'tok2', 'k1:h2', 't***')
  `;

  await insert(TENANT, "sent", SENT, 1);
  await insert(TENANT, "queued", QUEUED, 1);
  await insert(TENANT, "failed", FAILED, 1);
  await insert(TENANT, "sent", OUT_OF_WINDOW, 30);
  await admin`
    INSERT INTO awcms_push_messages
      (tenant_id, category, subscription_id, recipient_tenant_user_id,
       status, title, body, created_at, updated_at)
    SELECT ${OTHER_TENANT}, 'it.budget', ${otherSub}, ${otherUser}, 'sent', 't', 'b',
           now() - (g * interval '1 second'), now() - (g * interval '1 second')
    FROM generate_series(1, ${OTHER_TENANT_ROWS}) AS g
  `;
  await admin`VACUUM ANALYZE awcms_push_messages`;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("push delivery progress reads: query and plan budget (#1597 M-1)", () => {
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

  test("each read is one statement; a status over the cap reads exactly the cap, below it exact, older rows excluded", async () => {
    const runtime = getRuntimeSql();
    const counts = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) => readPushCounts(counting, TENANT))
    );

    expect(counts.queries).toBe(1);
    expect(counts.result.sent).toBe(PUSH_PROGRESS_COUNT_CAP);
    expect(counts.result.queued).toBe(QUEUED);
    expect(counts.result.failed).toBe(FAILED);
    expect(counts.result.sending).toBe(0);

    const head = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) => readPushHead(counting, TENANT))
    );

    expect(head.queries).toBe(1);

    const changes = await withTenantOrThrow(runtime, TENANT, (tx) =>
      countQueries(tx, (counting) =>
        readPushChangesSince(counting, TENANT, zeroPushCursor(), 50)
      )
    );

    expect(changes.queries).toBe(1);
    expect(changes.result.items).toHaveLength(50);
    expect(changes.result.more).toBe(true);
  });

  test("the real counts statement, bound as the stream binds it, uses the window index, never scans the table, and reads about statuses x cap entries, not the burst", async () => {
    const admin = getAdminSql();
    const connection = await admin.reserve();

    try {
      const stats = async () => {
        await connection`SELECT pg_stat_clear_snapshot()`;
        const rows = (await connection`
          SELECT
            (SELECT coalesce(sum(idx_scan), 0) FROM pg_stat_user_indexes
              WHERE indexrelname = 'awcms_push_messages_progress_window_idx')::int AS window_scans,
            (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
              WHERE indexrelname = 'awcms_push_messages_progress_window_idx')::int AS window_tuples,
            (SELECT seq_scan FROM pg_stat_user_tables
              WHERE relname = 'awcms_push_messages')::int AS seq_scans
        `) as {
          window_scans: number;
          window_tuples: number;
          seq_scans: number;
        }[];

        return rows[0]!;
      };

      await connection`SELECT pg_stat_force_next_flush()`;
      const before = await stats();

      await connection.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        await readPushCounts(tx, TENANT);
      });

      await connection`SELECT pg_stat_force_next_flush()`;
      const after = await stats();

      expect(after.window_scans - before.window_scans).toBeGreaterThanOrEqual(
        1
      );
      expect(after.seq_scans - before.seq_scans).toBe(0);
      // Six statuses, each probe stops at the cap: far below the 60 000 'sent'
      // rows an unbounded count would walk.
      expect(after.window_tuples - before.window_tuples).toBeLessThan(
        6 * PUSH_PROGRESS_COUNT_CAP + 1_000
      );
    } finally {
      connection.release();
    }
  });
});
