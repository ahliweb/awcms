/**
 * Plan budget for the realtime inbox reads (Issue #1595, split from #1171).
 *
 * `inbox.status.progress` runs `readInboxCounts` (a five-key `count(*) FILTER`)
 * and the head / changes-since / cursor / snapshot reads once per tick per
 * stream, driven by the cross-instance wake hint (#1435) and the live-count
 * panel (#1580). Nothing guarded their plan.
 *
 * ## What is measured, and how it avoids the two known traps
 *
 * - NOT "no Seq Scan" by itself, and never `enable_seqscan = off` (that makes
 *   the assertion vacuous: the planner is forbidden the plan being tested).
 *   The REAL exported function runs, with its values bound exactly as the
 *   stream binds them, as the runtime role in tenant context, and the
 *   transaction-local statistics counters say how much it TOUCHED:
 *   `pg_stat_get_xact_tuples_returned/fetched` and `blocks_fetched` of the
 *   table and of every one of its indexes, before and after the call.
 * - Those numbers are compared with a WRITTEN budget (below), in absolute
 *   terms against the size of the fixture, so the budget cannot pass merely
 *   because the planner chose something cheap-looking by name.
 * - The fixture is `INBOX_PLAN_ROWS` conversations (default 50,000) spread
 *   over three tenants (60/20/20), ~3% of them active (open/pending).
 * - A control proves the budget measures something: with the partial index
 *   `awcms_inbox_conversations_active_work_idx` dropped, the counts read
 *   touches far more than the budget, so the test goes red.
 *
 * ## Budget (rows of the caller's tenant: T, active rows of it: A)
 *
 * | read                       | index tuples touched | heap tuples touched | blocks fetched |
 * | -------------------------- | -------------------- | ------------------- | -------------- |
 * | counts (unconfined/scoped) | <= 2 * A             | <= A / 10 (index-only after VACUUM) | <= A / 8 + 30 |
 * | head / snapshot recent     | <= 300               | <= 300              | <= 60          |
 * | changes since (limit 50)   | <= 400               | <= 400              | <= 80          |
 * | cursor honourable          | <= 10                | <= 10               | <= 30          |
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  isInboxCursorHonourable,
  readInboxChangesSince,
  readInboxCounts,
  readInboxHead,
  readInboxStatusSnapshot,
  zeroInboxCursor,
  encodeInboxCursor,
  type InboxStatusVisibility
} from "../../src/modules/omnichannel-inbox/application/inbox-status-progress";
import type { ConversationVisibility } from "../../src/modules/omnichannel-inbox/application/conversation-directory";
import type { ProgressTopicContext } from "../../src/modules/_shared/progress-sse-route";

const TENANT = "f1595000-0000-4000-8000-000000000001";
const OTHER_TENANTS = [
  "f1595000-0000-4000-8000-000000000002",
  "f1595000-0000-4000-8000-000000000003"
];
const BRAND_A = "f1595000-0000-4000-8000-0000000000b1";
const BRAND_B = "f1595000-0000-4000-8000-0000000000b2";

const TOTAL_ROWS = Math.max(
  1_000,
  Number(process.env.INBOX_PLAN_ROWS ?? "50000") || 50_000
);
const MAIN_ROWS = Math.floor(TOTAL_ROWS * 0.6);
const OTHER_ROWS = Math.floor(TOTAL_ROWS * 0.2);
const ACTIVE_EVERY = 33; // ~3% of rows are open/pending
const MAIN_ACTIVE = Math.floor((MAIN_ROWS - 1) / ACTIVE_EVERY) + 1;

const unconfined: ConversationVisibility = { unconfined: true, scopeKeys: [] };
const confinedToA: ConversationVisibility = {
  unconfined: false,
  scopeKeys: [`office:${BRAND_A}`]
};

async function seed(): Promise<void> {
  const admin = getAdminSql();

  for (const [index, id] of [TENANT, ...OTHER_TENANTS].entries()) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${`plan-${index}`}, ${`Plan ${index}`})
    `;
  }

  // Active rows (open/pending) are every ACTIVE_EVERY-th; the rest are
  // resolved/closed. Scope: even g brand A, odd g brand B, every 10th unscoped.
  for (const [id, rows] of [
    [TENANT, MAIN_ROWS],
    [OTHER_TENANTS[0]!, OTHER_ROWS],
    [OTHER_TENANTS[1]!, OTHER_ROWS]
  ] as const) {
    await admin`
      INSERT INTO awcms_inbox_conversations
        (tenant_id, source_kind, source_ref, business_scope_type,
         business_scope_id, first_inbound_at, last_inbound_at, awaiting_since,
         status, response_due_kind, response_due_at, created_at, updated_at)
      SELECT ${id}, 'website', gen_random_uuid(),
             CASE WHEN g % 10 = 0 THEN NULL ELSE 'office' END,
             CASE WHEN g % 10 = 0 THEN NULL
                  WHEN g % 2 = 0 THEN ${BRAND_A}::uuid ELSE ${BRAND_B}::uuid END,
             now() - interval '2 days', now() - interval '2 days',
             CASE WHEN g % ${ACTIVE_EVERY} = 0 THEN now() - interval '1 day' END,
             CASE WHEN g % ${ACTIVE_EVERY} = 0 THEN
                    (ARRAY['open','pending'])[1 + (g / ${ACTIVE_EVERY}) % 2]
                  ELSE (ARRAY['resolved','closed'])[1 + g % 2] END,
             CASE WHEN g % ${ACTIVE_EVERY} = 0 THEN 'first' END,
             CASE WHEN g % ${ACTIVE_EVERY} = 0 THEN now() - interval '1 hour' END,
             now() - (g * interval '1 second'),
             now() - (g * interval '1 second')
      FROM generate_series(0, ${rows - 1}) AS g
    `;
  }

  await admin`VACUUM ANALYZE awcms_inbox_conversations`;
}

type Touched = {
  indexTuples: number;
  heapTuples: number;
  blocks: number;
};

const SNAPSHOT_SQL = `
  SELECT
    coalesce((SELECT sum(pg_stat_get_xact_tuples_returned(i.indexrelid))
              FROM pg_index i
              WHERE i.indrelid = 'awcms_inbox_conversations'::regclass), 0)::bigint AS index_tuples,
    (pg_stat_get_xact_tuples_returned('awcms_inbox_conversations'::regclass)
     + pg_stat_get_xact_tuples_fetched('awcms_inbox_conversations'::regclass))::bigint AS heap_tuples,
    (coalesce((SELECT sum(pg_stat_get_xact_blocks_fetched(i.indexrelid))
               FROM pg_index i
               WHERE i.indrelid = 'awcms_inbox_conversations'::regclass), 0)
     + pg_stat_get_xact_blocks_fetched('awcms_inbox_conversations'::regclass))::bigint AS blocks
`;

async function counters(tx: Bun.SQL): Promise<Touched> {
  const rows = (await tx.unsafe(SNAPSHOT_SQL)) as {
    index_tuples: string | number;
    heap_tuples: string | number;
    blocks: string | number;
  }[];
  const row = rows[0]!;

  return {
    indexTuples: Number(row.index_tuples),
    heapTuples: Number(row.heap_tuples),
    blocks: Number(row.blocks)
  };
}

/** Runs the real read as the runtime role in tenant context and returns what it touched. */
async function touched<T>(
  fn: (tx: Bun.SQL) => Promise<T>
): Promise<{ result: T; touched: Touched }> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    const before = await counters(tx);
    const result = await fn(tx);
    const after = await counters(tx);

    return {
      result,
      touched: {
        indexTuples: after.indexTuples - before.indexTuples,
        heapTuples: after.heapTuples - before.heapTuples,
        blocks: after.blocks - before.blocks
      }
    };
  });
}

/** The cursor of the row `offset` positions behind the newest one (an in-use position, not the head). */
async function cursorBehindHead(offset: number): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros,
           id::text AS id
    FROM awcms_inbox_conversations
    WHERE tenant_id = ${TENANT}
    ORDER BY updated_at DESC, id DESC
    OFFSET ${offset} LIMIT 1
  `) as { micros: string; id: string }[];

  return encodeInboxCursor({
    micros: rows[0]!.micros,
    conversationId: rows[0]!.id
  });
}

const now = new Date();
const suite = integrationEnabled ? describe : describe.skip;

suite("inbox status reads: plan budget (#1595)", () => {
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

  test("counts: touches the caller's ACTIVE rows only (index-only), unconfined and scoped, and the totals are right", async () => {
    for (const [visibility, expectedActive] of [
      [unconfined, MAIN_ACTIVE]
    ] as const) {
      const { result, touched: used } = await touched((tx) =>
        readInboxCounts(tx, TENANT, visibility, now)
      );

      expect(result.open + result.pending).toBe(expectedActive);
      expect(used.indexTuples).toBeLessThanOrEqual(2 * expectedActive);
      expect(used.heapTuples).toBeLessThanOrEqual(
        Math.ceil(expectedActive / 10)
      );
      expect(used.blocks).toBeLessThanOrEqual(
        Math.ceil(expectedActive / 8) + 30
      );
    }

    const scoped = await touched((tx) =>
      readInboxCounts(tx, TENANT, confinedToA, now)
    );

    expect(scoped.result.open + scoped.result.pending).toBeGreaterThan(0);
    expect(scoped.result.open + scoped.result.pending).toBeLessThan(
      MAIN_ACTIVE
    );
    expect(scoped.touched.indexTuples).toBeLessThanOrEqual(2 * MAIN_ACTIVE);
    expect(scoped.touched.heapTuples).toBeLessThanOrEqual(
      Math.ceil(MAIN_ACTIVE / 10)
    );
    expect(scoped.touched.blocks).toBeLessThanOrEqual(
      Math.ceil(MAIN_ACTIVE / 8) + 30
    );
  });

  test("head, snapshot recent, changes-since and cursor check each touch a bounded handful of rows, not the table", async () => {
    for (const visibility of [unconfined, confinedToA]) {
      const head = await touched((tx) => readInboxHead(tx, TENANT, visibility));

      expect(head.touched.indexTuples).toBeLessThanOrEqual(300);
      expect(head.touched.heapTuples).toBeLessThanOrEqual(300);
      expect(head.touched.blocks).toBeLessThanOrEqual(60);

      const fresh = await cursorBehindHead(100);
      const changes = await touched((tx) =>
        readInboxChangesSince(tx, TENANT, visibility, fresh, 50)
      );

      expect(changes.result.items.length).toBeGreaterThan(0);
      expect(changes.touched.indexTuples).toBeLessThanOrEqual(400);
      expect(changes.touched.heapTuples).toBeLessThanOrEqual(400);
      expect(changes.touched.blocks).toBeLessThanOrEqual(80);

      // From "nothing seen yet" the page is still limit-bound, never the table.
      const fromZero = await touched((tx) =>
        readInboxChangesSince(tx, TENANT, visibility, zeroInboxCursor(), 50)
      );

      expect(fromZero.result.items).toHaveLength(50);
      expect(fromZero.result.more).toBe(true);
      expect(fromZero.touched.indexTuples).toBeLessThanOrEqual(400);
      expect(fromZero.touched.heapTuples).toBeLessThanOrEqual(400);
      expect(fromZero.touched.blocks).toBeLessThanOrEqual(80);

      const honourable = await touched((tx) =>
        isInboxCursorHonourable(tx, TENANT, visibility, fresh)
      );

      expect(honourable.touched.indexTuples).toBeLessThanOrEqual(10);
      expect(honourable.touched.heapTuples).toBeLessThanOrEqual(10);
      expect(honourable.touched.blocks).toBeLessThanOrEqual(30);

      const snapshotVisibility: InboxStatusVisibility = {
        counts: visibility,
        rows: visibility
      };
      const snapshot = await touched((tx) =>
        readInboxStatusSnapshot(
          {
            tx,
            tenantId: TENANT,
            now
          } as unknown as ProgressTopicContext,
          snapshotVisibility,
          20
        )
      );

      expect(snapshot.result.recent).toHaveLength(20);
      // head + counts + recent: head/recent bounded, counts active-bound.
      expect(snapshot.touched.indexTuples).toBeLessThanOrEqual(
        2 * MAIN_ACTIVE + 600
      );
      expect(snapshot.touched.heapTuples).toBeLessThanOrEqual(
        Math.ceil(MAIN_ACTIVE / 10) + 600
      );
    }
  });

  test("control: with the active-work partial index dropped the counts read blows the budget (the budget is not vacuous)", async () => {
    await getAdminSql().unsafe(
      "DROP INDEX awcms_inbox_conversations_active_work_idx"
    );
    await getAdminSql()`ANALYZE awcms_inbox_conversations`;

    const { touched: used } = await touched((tx) =>
      readInboxCounts(tx, TENANT, unconfined, now)
    );

    // Without the index the tenant's whole history is read.
    expect(
      used.indexTuples > 2 * MAIN_ACTIVE ||
        used.heapTuples > Math.ceil(MAIN_ACTIVE / 10)
    ).toBe(true);
    expect(used.indexTuples + used.heapTuples).toBeGreaterThan(MAIN_ROWS / 2);
  });

  test("control: with the keyset index dropped the changes-since read blows its budget (the budget is not vacuous)", async () => {
    await getAdminSql().unsafe(
      "DROP INDEX awcms_inbox_conversations_progress_idx"
    );
    await getAdminSql()`ANALYZE awcms_inbox_conversations`;

    const { result, touched: used } = await touched((tx) =>
      readInboxChangesSince(tx, TENANT, unconfined, zeroInboxCursor(), 50)
    );

    expect(result.items).toHaveLength(50);
    expect(
      used.indexTuples > 400 || used.heapTuples > 400 || used.blocks > 80
    ).toBe(true);
  });
});
