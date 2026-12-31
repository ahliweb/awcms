/**
 * Issue #1397 (owner decision of 31 December 2026): run histories, consumer
 * effect markers, daily rollups and preview sessions are deleted by age.
 *
 * Everything runs as `awcms_worker` through `runDataLifecycleArchivePurge`, the
 * function the scheduled job calls, so the grants of sql/1430 are what is
 * tested. Ages are written with the database clock. Rows are seeded with the
 * foreign keys suspended: no parent is under test here. Gated on
 * `DATABASE_URL` (harness section Gating).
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
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES,
  pinPolicyExpression
} from "../../scripts/security-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import { runDataLifecycleArchivePurge } from "../../src/modules/data-lifecycle/application/archive-purge-job";

const TENANT = "a1397000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a1397000-0000-4000-8000-00000000000b";

/** None of the descriptors under test is archivable. */
const noArchive = {
  kind: "local_offline",
  write: async () => {
    throw new Error("nothing is archivable here");
  }
} as unknown as ArchivePort;

const ago = (days: number): string => `now() - interval '${days} days'`;
const day = (daysAgo: number): string => `current_date - ${daysAgo}`;
const text = (value: string): string => `'${value}'`;
const uuid = "gen_random_uuid()";

let sequence = 0;
const unique = (prefix: string): string => `${prefix}-${++sequence}`;

async function seed(
  table: string,
  values: Record<string, string>,
  tenantId = TENANT
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const columns = Object.keys(values);
    const rows = (await tx.unsafe(
      `INSERT INTO ${table} (tenant_id, ${columns.join(", ")})
       VALUES ('${tenantId}', ${columns.map((c) => values[c]).join(", ")})
       RETURNING id`
    )) as { id: string }[];

    return rows[0]!.id;
  });
}

type Seeded = {
  table: string;
  /** Deleted by the purge. */
  old: string;
  /** Kept: younger than the period, or a state that has to stay. */
  kept: string[];
};

function indexRun(status: string, days: number, tenantId = TENANT) {
  return seed(
    "awcms_site_search_index_runs",
    {
      run_type: text("rebuild"),
      status: text(status),
      started_at: ago(days),
      finished_at: ago(days)
    },
    tenantId
  );
}

function pushBatch(days: number, tenantId = TENANT) {
  return seed(
    "awcms_sync_push_batches",
    {
      node_id: uuid,
      batch_id: text(unique("batch")),
      event_count: "1",
      created_at: ago(days)
    },
    tenantId
  );
}

function rebuildRun(status: string, days: number) {
  return seed("awcms_reporting_rebuild_runs", {
    projection_key: text("test.projection"),
    status: text(status),
    started_at: ago(days),
    completed_at: ago(days)
  });
}

function reconciliationRun(days: number) {
  return seed("awcms_reporting_reconciliation_runs", {
    projection_key: text("test.projection"),
    mismatch: "false",
    executed_at: ago(days)
  });
}

async function effect(days: number, withDelivery = false) {
  const eventId = crypto.randomUUID();

  if (withDelivery) {
    await seed("awcms_domain_event_deliveries", {
      event_id: text(eventId),
      event_sequence: "1",
      event_type: text("awcms.test.happened"),
      event_version: text("1"),
      order_key: text("test"),
      consumer_name: text("test_consumer"),
      status: text("dead_letter"),
      dead_letter_at: ago(days)
    });
  }

  return seed("awcms_domain_event_consumer_effects", {
    consumer_name: text("test_consumer"),
    event_id: text(eventId),
    applied_at: ago(days)
  });
}

function activity(days: number) {
  return seed("awcms_domain_event_activity_daily", {
    activity_date: day(days),
    event_type: text("awcms.test.happened"),
    event_count: "1"
  });
}

/** `days` is the age of the expiry; a negative number is in the future. */
function previewSession(days: number) {
  return seed("awcms_theming_preview_sessions", {
    token_hash: "md5(random()::text) || md5(random()::text)",
    version_id: uuid,
    created_at: ago(30),
    expires_at: ago(days)
  });
}

async function seedAll(): Promise<Record<string, Seeded>> {
  return {
    "site_search.index_runs": {
      table: "awcms_site_search_index_runs",
      old: await indexRun("succeeded", 100),
      kept: [await indexRun("succeeded", 80), await indexRun("running", 100)]
    },
    "sync_storage.sync_push_batches": {
      table: "awcms_sync_push_batches",
      old: await pushBatch(100),
      kept: [await pushBatch(80)]
    },
    "reporting.rebuild_runs": {
      table: "awcms_reporting_rebuild_runs",
      old: await rebuildRun("completed", 190),
      kept: [
        await rebuildRun("completed", 170),
        await rebuildRun("running", 190)
      ]
    },
    "reporting.reconciliation_runs": {
      table: "awcms_reporting_reconciliation_runs",
      old: await reconciliationRun(190),
      kept: [await reconciliationRun(170)]
    },
    "domain_event_runtime.consumer_effects": {
      table: "awcms_domain_event_consumer_effects",
      old: await effect(190),
      kept: [await effect(170), await effect(190, true)]
    },
    "domain_event_runtime.activity_daily": {
      table: "awcms_domain_event_activity_daily",
      old: await activity(740),
      kept: [await activity(720)]
    },
    "theming.preview_sessions": {
      table: "awcms_theming_preview_sessions",
      old: await previewSession(8),
      kept: [await previewSession(6), await previewSession(-1)]
    }
  };
}

async function present(table: string, ids: string[]): Promise<string[]> {
  const rows = (await getAdminSql().unsafe(`SELECT id FROM ${table}`)) as {
    id: string;
  }[];
  const found = new Set(rows.map((row) => row.id));

  return ids.filter((id) => found.has(id));
}

const run = (dryRun = false) =>
  runDataLifecycleArchivePurge(
    getWorkerRoleSql(),
    { dryRun, correlationId: "operational-history-retention" },
    { archivePort: noArchive, tenants: [{ id: TENANT }] as never }
  );

const suite = integrationEnabled ? describe : describe.skip;

suite("retention of operational history (#1397)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'tenant-1397', 'Tenant 1397', 'active'),
             (${OTHER_TENANT}, 'tenant-1397b', 'Tenant 1397 B', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
  });

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      // Not a skip: a green result without the role would prove nothing.
      if (!workerRoleActivated) {
        throw new Error("awcms_worker is not activated; apply sql/ first.");
      }

      await body();
    });
  }

  workerTest("a dry run deletes nothing", async () => {
    const seeded = await seedAll();
    const { descriptorFailures } = await run(true);

    expect(descriptorFailures).toEqual([]);

    for (const { table, old, kept } of Object.values(seeded)) {
      expect(await present(table, [old, ...kept])).toEqual([old, ...kept]);
    }
  });

  workerTest(
    "old rows go; young rows, running runs and needed markers stay",
    async () => {
      const seeded = await seedAll();
      const { descriptorFailures } = await run();

      expect(descriptorFailures).toEqual([]);

      for (const [key, { table, old, kept }] of Object.entries(seeded)) {
        expect({ key, left: await present(table, [old, ...kept]) }).toEqual({
          key,
          left: kept
        });
      }
    }
  );

  workerTest("a legal hold keeps the rows of its descriptor", async () => {
    const seeded = await seedAll();
    await seed("awcms_data_lifecycle_legal_holds", {
      descriptor_key: text("sync_storage.sync_push_batches"),
      scope_description: text("test"),
      reason: text("test"),
      authority_reference: text("test"),
      requested_by: uuid
    });
    const { descriptorFailures } = await run();

    expect(descriptorFailures).toEqual([]);

    const held = seeded["sync_storage.sync_push_batches"]!;
    const free = seeded["reporting.reconciliation_runs"]!;

    expect(await present(held.table, [held.old])).toEqual([held.old]);
    expect(await present(free.table, [free.old])).toEqual([]);
  });

  workerTest("a run for one tenant leaves another tenant's rows", async () => {
    const mine = await pushBatch(100);
    const theirs = await pushBatch(100, OTHER_TENANT);
    const theirRun = await indexRun("succeeded", 100, OTHER_TENANT);

    await run();

    expect(await present("awcms_sync_push_batches", [mine, theirs])).toEqual([
      theirs
    ]);
    expect(await present("awcms_site_search_index_runs", [theirRun])).toEqual([
      theirRun
    ]);
  });

  /** What an unconditional DELETE by the worker leaves, the floors alone. */
  async function deleteAsWorker(table: string): Promise<void> {
    await withTenantOrThrow(getWorkerRoleSql(), TENANT, async (tx) => {
      await tx.unsafe(`DELETE FROM ${table}`);
    });
  }

  workerTest("the floor keeps a young push batch from the worker", async () => {
    const old = await pushBatch(91);
    const young = await pushBatch(89);

    await deleteAsWorker("awcms_sync_push_batches");

    expect(await present("awcms_sync_push_batches", [old, young])).toEqual([
      young
    ]);
  });

  workerTest(
    "the floor keeps a young or still needed effect marker from the worker",
    async () => {
      const old = await effect(181);
      const young = await effect(179);
      const needed = await effect(181, true);

      await deleteAsWorker("awcms_domain_event_consumer_effects");

      expect(
        await present("awcms_domain_event_consumer_effects", [
          old,
          young,
          needed
        ])
      ).toEqual([young, needed]);
    }
  );

  test("the floors are the reviewed ones, and a loosened one is noticed", async () => {
    const admin = getAdminSql();

    for (const pin of OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
      const rolledBack = new Error("roll back");
      // tx-swallow-ok: the throw is the rollback; `begin` owns the transaction.
      await admin
        .begin(async (tx) => {
          await tx.unsafe(
            `ALTER POLICY ${pin.policy} ON ${pin.table} USING (true)`
          );
          expect(await pinPolicyExpression(tx, pin)).not.toBeNull();
          throw rolledBack;
        })
        .catch((error: unknown) => {
          if (error !== rolledBack) throw error;
        });
    }
  });

  workerTest("the worker cannot read a preview token hash", async () => {
    await previewSession(8);

    await expect(
      withTenantOrThrow(getWorkerRoleSql(), TENANT, async (tx) => {
        await tx`SELECT token_hash FROM awcms_theming_preview_sessions`;
      })
    ).rejects.toThrow(/permission denied/);
  });
});
