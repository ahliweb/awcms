/**
 * Issue #1397: the three append-only histories are archived, then deleted. The
 * job runs as `awcms_worker` with the real local adapter, so the grants, floors
 * and mark guard of sql/1590 are what is tested. Ages use the database clock.
 * Rows are seeded with the foreign keys suspended: no parent is under test here.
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
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES,
  HISTORY_ARCHIVE_MARK_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction
} from "../../scripts/security-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runDataLifecycleArchivePurge } from "../../src/modules/data-lifecycle/application/archive-purge-job";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import {
  ARCHIVE_STORE_MARKER,
  createLocalArchiveAdapter
} from "../../src/modules/data-lifecycle/infrastructure/local-archive-adapter";

const TENANT = "a1397300-0000-4000-8000-00000000000a";
const OTHER = "a1397300-0000-4000-8000-00000000000b";

const uuid = "gen_random_uuid()";
const ago = (days: number): string => `now() - interval '${days} days'`;

type History = {
  key: string;
  table: string;
  days: number;
  cursor: string;
  columns: Record<string, string>;
};

const HISTORIES: readonly History[] = [
  {
    key: "identity_access.business_scope_assignment_events",
    table: "awcms_business_scope_assignment_events",
    days: 730,
    cursor: "occurred_at",
    columns: { assignment_id: uuid, event_type: "'granted'" }
  },
  {
    key: "tenant_admin.tenant_status_transitions",
    table: "awcms_tenant_status_transitions",
    days: 730,
    cursor: "created_at",
    columns: { from_status: "'active'", to_status: "'suspended'" }
  },
  {
    key: "domain_event_runtime.event_replays",
    table: "awcms_domain_event_replays",
    days: 180,
    cursor: "created_at",
    columns: {
      original_delivery_id: uuid,
      replay_delivery_id: uuid,
      requested_by: uuid,
      reason: "'test'"
    }
  }
];

async function seedRow(
  table: string,
  values: Record<string, string>
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const columns = Object.keys(values);
    const rows = (await tx.unsafe(
      `INSERT INTO ${table} (${columns.join(", ")})
       VALUES (${columns.map((c) => values[c]).join(", ")})
       RETURNING id`
    )) as { id: string }[];

    return rows[0]!.id;
  });
}

const history = (
  entry: History,
  age: number,
  tenant = TENANT,
  extra: Record<string, string> = {}
) =>
  seedRow(entry.table, {
    tenant_id: `'${tenant}'`,
    [entry.cursor]: ago(age),
    ...entry.columns,
    ...extra
  });

async function present(table: string, ids: string[]): Promise<string[]> {
  const rows = (await getAdminSql().unsafe(`SELECT id FROM ${table}`)) as {
    id: string;
  }[];
  const found = new Set(rows.map((row) => row.id));

  return ids.filter((id) => found.has(id));
}

async function marked(table: string): Promise<number> {
  const rows = (await getAdminSql().unsafe(
    `SELECT count(*)::int AS n FROM ${table} WHERE archived_at IS NOT NULL`
  )) as { n: number }[];

  return rows[0]!.n;
}

/** One old, one young and one old row of another tenant, in every history. */
async function seedHistories() {
  return Promise.all(
    HISTORIES.map(async (entry) => ({
      ...entry,
      old: await history(entry, entry.days + 1),
      young: await history(entry, entry.days - 1),
      other: await history(entry, entry.days + 1, OTHER)
    }))
  );
}

let archiveRoot = "";

const run = (
  options: {
    archivePort?: ArchivePort;
    archiveStoreConfigured?: boolean;
    dryRun?: boolean;
  } = {}
) =>
  runDataLifecycleArchivePurge(
    getWorkerRoleSql(),
    {
      dryRun: options.dryRun ?? false,
      correlationId: "append-only-history-archive"
    },
    {
      archivePort:
        options.archivePort ?? createLocalArchiveAdapter(archiveRoot),
      archiveStoreConfigured: options.archiveStoreConfigured ?? true,
      tenants: [{ id: TENANT }] as never
    }
  );

const suite = integrationEnabled ? describe : describe.skip;

suite("archive, then delete, of the append-only histories (#1397)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    archiveRoot = await mkdtemp(join(tmpdir(), "awcms-history-archive-"));
    await writeFile(join(archiveRoot, ARCHIVE_STORE_MARKER), "");
  });

  afterAll(async () => {
    await rm(archiveRoot, { recursive: true, force: true });
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'tenant-1397h', 'Tenant 1397 H', 'active'),
             (${OTHER}, 'tenant-1397i', 'Tenant 1397 I', 'active')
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

  workerTest(
    "an old row is deleted once its copy is on disk; young and foreign rows stay",
    async () => {
      const seeded = await seedHistories();

      const result = await run();

      expect(result.descriptorFailures).toEqual([]);
      expect(result.archiveStoreMissing).toEqual([]);

      for (const entry of seeded) {
        expect(
          await present(entry.table, [entry.old, entry.young, entry.other])
        ).toEqual([entry.young, entry.other]);
      }

      const manifests = (await getAdminSql()`
        SELECT descriptor_key, artifact_location, checksum_hex, status, row_count
        FROM awcms_data_lifecycle_archive_manifests
        WHERE tenant_id = ${TENANT}
      `) as {
        artifact_location: string;
        checksum_hex: string;
        status: string;
        row_count: number;
      }[];
      const adapter = createLocalArchiveAdapter(archiveRoot);
      const archived: unknown[] = [];

      for (const manifest of manifests) {
        expect(manifest.status).toBe("verified");
        expect(
          await adapter.verify(
            manifest.artifact_location,
            manifest.checksum_hex
          )
        ).toBe(true);
        archived.push(
          ...(await adapter.read(manifest.artifact_location)).map(
            (row) => row.id
          )
        );
      }

      expect(archived.sort()).toEqual(seeded.map((entry) => entry.old).sort());
    }
  );

  workerTest(
    "without a configured store nothing is marked or deleted",
    async () => {
      const seeded = await seedHistories();

      const result = await run({ archiveStoreConfigured: false });

      expect(result.archiveStoreMissing).toHaveLength(HISTORIES.length);
      for (const entry of seeded) {
        expect(await present(entry.table, [entry.old])).toEqual([entry.old]);
        expect(await marked(entry.table)).toBe(0);
      }
    }
  );

  workerTest(
    "a configured root without the marker file deletes nothing",
    async () => {
      const seeded = await seedHistories();

      const result = await run({
        archivePort: createLocalArchiveAdapter(join(archiveRoot, "unmounted"))
      });

      expect(result.archiveStoreMissing).toHaveLength(HISTORIES.length);
      for (const entry of seeded) {
        expect(await present(entry.table, [entry.old])).toEqual([entry.old]);
        expect(await marked(entry.table)).toBe(0);
      }
    }
  );

  workerTest(
    "a marked row whose artifact is gone stays, and the job says so",
    async () => {
      for (const entry of HISTORIES) {
        const old = await history(entry, entry.days + 1, TENANT, {
          archived_at: "now()"
        });
        await getAdminSql().unsafe(
          `INSERT INTO awcms_data_lifecycle_archive_manifests
             (tenant_id, descriptor_key, archive_port, artifact_location,
              checksum_hex, format, schema_version, row_count, status,
              restore_procedure_ref, cursor_range_start, cursor_range_end)
           SELECT $1, $2, 'local_offline', $3, repeat('a', 64), 'jsonl', '1', 1,
                  'verified', 'test',
                  r.${entry.cursor}, r.${entry.cursor}
           FROM ${entry.table} AS r WHERE r.id = $4`,
          [TENANT, entry.key, join(archiveRoot, "gone.jsonl"), old]
        );

        const result = await run();

        expect(result.descriptorFailures).toContain(`${TENANT}:${entry.key}`);
        expect(await present(entry.table, [old])).toEqual([old]);
      }
    }
  );

  workerTest(
    "a copy that does not verify marks and deletes nothing",
    async () => {
      const seeded = await seedHistories();
      const adapter = createLocalArchiveAdapter(archiveRoot);

      const result = await run({
        archivePort: { ...adapter, verify: async () => false }
      });

      expect(result.descriptorFailures.length).toBeGreaterThanOrEqual(
        HISTORIES.length
      );
      for (const entry of seeded) {
        expect(await present(entry.table, [entry.old])).toEqual([entry.old]);
        expect(await marked(entry.table)).toBe(0);
      }
    }
  );

  workerTest("a dry run changes nothing", async () => {
    const seeded = await seedHistories();

    await run({ dryRun: true });

    for (const entry of seeded) {
      expect(await present(entry.table, [entry.old])).toEqual([entry.old]);
      expect(await marked(entry.table)).toBe(0);
    }
  });

  workerTest("a legal hold wins over the age", async () => {
    const seeded = await seedHistories();
    await seedRow("awcms_data_lifecycle_legal_holds", {
      tenant_id: `'${TENANT}'`,
      scope_description: "'test'",
      reason: "'test'",
      authority_reference: "'test'",
      requested_by: uuid
    });

    expect((await run()).descriptorFailures).toEqual([]);

    for (const entry of seeded) {
      expect(await present(entry.table, [entry.old])).toEqual([entry.old]);
      expect(await marked(entry.table)).toBe(0);
    }
  });

  workerTest(
    "the floor keeps an unarchived or young row from the worker",
    async () => {
      for (const entry of HISTORIES) {
        const mark = { archived_at: "now()" };
        const archivedOld = await history(entry, entry.days + 1, TENANT, mark);
        const archivedYoung = await history(
          entry,
          entry.days - 1,
          TENANT,
          mark
        );
        const unarchived = await history(entry, entry.days + 1);
        const foreign = await history(entry, entry.days + 1, OTHER, mark);

        // Unconditional: the policies alone decide.
        await withTenantOrThrow(getWorkerRoleSql(), TENANT, async (tx) => {
          await tx.unsafe(`DELETE FROM ${entry.table}`);
        });

        expect(
          await present(entry.table, [
            archivedOld,
            archivedYoung,
            unarchived,
            foreign
          ])
        ).toEqual([archivedYoung, unarchived, foreign]);
      }
    }
  );

  test("the application role cannot change, remove or pre-mark history", async () => {
    if (!appRoleActivated) {
      throw new Error("awcms_app is not activated; apply sql/ first.");
    }

    for (const entry of HISTORIES) {
      await history(entry, 1);

      for (const statement of [
        `UPDATE ${entry.table} SET archived_at = now()`,
        `DELETE FROM ${entry.table}`
      ]) {
        await expect(
          withTenantOrThrow(getAppRoleSql(), TENANT, async (tx) => {
            await tx.unsafe(statement);
          })
        ).rejects.toThrow(/permission denied/);
      }

      const values: Record<string, string> = {
        tenant_id: `'${TENANT}'`,
        archived_at: "now()",
        ...entry.columns
      };
      const columns = Object.keys(values);

      await expect(
        withTenantOrThrow(getAppRoleSql(), TENANT, async (tx) => {
          await tx.unsafe(
            `INSERT INTO ${entry.table} (${columns.join(", ")})
             VALUES (${columns.map((c) => values[c]).join(", ")})`
          );
        })
      ).rejects.toThrow(/only the archive job/);
    }
  });

  test("the floors and the mark guards are the reviewed ones", async () => {
    for (const pin of APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(getAdminSql(), pin)).toBeNull();
    }
    for (const pin of HISTORY_ARCHIVE_MARK_TRIGGERS) {
      expect(await pinTriggerFunction(getAdminSql(), pin)).toBeNull();
    }
  });
});
