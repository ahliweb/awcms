/**
 * Issue #1397: the three append-only histories are archived, then deleted. The
 * job runs as `awcms_worker` with the real local adapter, so the grants, floors
 * and mark guard of sql/1590 are what is tested. Ages use the database clock.
 * Rows are seeded with the foreign keys suspended. The parents that name a
 * person are real: a row whose person cannot be resolved stays (ADR-0203).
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
import { lockTenantRetentionExclusive } from "../../src/lib/database/tenant-retention-lock";
import { listModules } from "../../src/modules";
import {
  runDataLifecycleArchivePurge,
  runGenericArchivePass
} from "../../src/modules/data-lifecycle/application/archive-purge-job";
import { planLifecycleDryRun } from "../../src/modules/data-lifecycle/application/dry-run-planner";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import {
  ARCHIVE_STORE_MARKER,
  createLocalArchiveAdapter
} from "../../src/modules/data-lifecycle/infrastructure/local-archive-adapter";

const TENANT = "a1397300-0000-4000-8000-00000000000a";
const OTHER = "a1397300-0000-4000-8000-00000000000b";
/** The tenant of the operators who change a tenant's status. */
const PLATFORM = "a1397300-0000-4000-8000-00000000000f";
/** The account the replays name, and the assignment of the events. */
const ACCOUNT = "a1397300-0000-4000-8000-0000000000a1";
const ASSIGNMENT = "a1397300-0000-4000-8000-0000000000a2";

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
    columns: { assignment_id: `'${ASSIGNMENT}'`, event_type: "'granted'" }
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
      requested_by: `'${ACCOUNT}'`,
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

let people = 0;

type Person = { userId: string; profileId: string };

/** A profile with an account in `tenant`. */
async function person(tenant: string, userId?: string): Promise<Person> {
  people += 1;

  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${`Person ${people}`}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile!.id}, ${`h-${people}@example.test`}, 'hash')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${userId ?? crypto.randomUUID()}, ${tenant}, ${identity!.id})
    RETURNING id
  `) as { id: string }[];

  return { userId: user!.id, profileId: profile!.id };
}

const assignment = (tenant: string, userId: string, id?: string) =>
  seedRow("awcms_business_scope_assignments", {
    id: id ? `'${id}'` : uuid,
    tenant_id: `'${tenant}'`,
    tenant_user_id: `'${userId}'`,
    scope_type: "'office'",
    scope_id: uuid,
    granted_by_tenant_user_id: uuid
  });

/** A request to restrict processing, waiting unless `applied`. */
async function restrict(tenant: string, profileId: string): Promise<string> {
  return seedRow("awcms_processing_restrictions", {
    tenant_id: `'${tenant}'`,
    profile_id: `'${profileId}'`,
    received_at: "now()",
    request_note: "'Asked by letter.'",
    recorded_by: uuid
  });
}

/** Withdrawn by the person. Foreign keys suspended, as the recorder is. */
async function withdraw(id: string): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");
    await tx`
      UPDATE awcms_processing_restrictions
      SET status = 'closed', decided_by = recorded_by, decided_at = now(),
          decision_reason = 'Withdrawn by letter.', close_cause = 'withdrawn'
      WHERE id = ${id}
    `;
  });
}

const descriptorOf = (entry: History, batchLimit?: number) => {
  const found = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((item) => item.key === entry.key)!;

  return { ...found, batchLimit: batchLimit ?? found.batchLimit };
};

const plan = (entry: History) =>
  withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
    planLifecycleDryRun(tx, descriptorOf(entry), TENANT, [], new Date())
  );

/** Until a session of this database waits for an advisory lock. */
async function lockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const [row] = (await getAdminSql()`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database
                        WHERE datname = current_database())
    `) as { waiting: number }[];

    if (row!.waiting > 0) return;
    await Bun.sleep(20);
  }

  throw new Error("nothing waited for a lock");
}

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
             (${OTHER}, 'tenant-1397i', 'Tenant 1397 I', 'active'),
             (${PLATFORM}, 'tenant-1397p', 'Platform 1397', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
    await person(TENANT, ACCOUNT);
    await assignment(TENANT, ACCOUNT, ASSIGNMENT);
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

  type Restricted = {
    entry: History;
    /** Row columns that name the restricted person. */
    columns: Record<string, string>;
    /** Where the restriction is recorded. */
    tenant: string;
    profileId: string;
  };

  /** One way each row can name a person, every one of them another person. */
  async function namedPeople(): Promise<Restricted[]> {
    const [events, transitions, replays] = HISTORIES as [
      History,
      History,
      History
    ];
    const holder = await person(TENANT);
    const actor = await person(TENANT);
    const operator = await person(PLATFORM);
    const requester = await person(TENANT);

    return [
      {
        entry: events,
        columns: {
          assignment_id: `'${await assignment(TENANT, holder.userId)}'`
        },
        tenant: TENANT,
        profileId: holder.profileId
      },
      {
        entry: events,
        columns: { actor_tenant_user_id: `'${actor.userId}'` },
        tenant: TENANT,
        profileId: actor.profileId
      },
      {
        entry: transitions,
        columns: {
          actor_tenant_id: `'${PLATFORM}'`,
          actor_tenant_user_id: `'${operator.userId}'`
        },
        tenant: PLATFORM,
        profileId: operator.profileId
      },
      {
        entry: replays,
        columns: { requested_by: `'${requester.userId}'` },
        tenant: TENANT,
        profileId: requester.profileId
      }
    ];
  }

  const seedNamed = (named: Restricted, age = named.entry.days + 10) =>
    history(named.entry, age, TENANT, named.columns);

  workerTest(
    "a restriction of any person a row names keeps it, until it ends",
    async () => {
      for (const named of await namedPeople()) {
        const held = await seedNamed(named);
        const free = await history(named.entry, named.entry.days + 1);
        const restriction = await restrict(named.tenant, named.profileId);

        expect(await plan(named.entry)).toMatchObject({
          eligibleCount: 2,
          heldCount: 1,
          blockedCount: 1
        });

        const result = await run();

        expect(result.descriptorFailures).toEqual([]);
        expect(await present(named.entry.table, [held, free])).toEqual([held]);
        // Neither copied nor deleted.
        expect(await marked(named.entry.table)).toBe(0);

        await withdraw(restriction);
        await run();

        expect(await present(named.entry.table, [held])).toEqual([]);
      }
    }
  );

  workerTest("a held row stops no other in a full batch", async () => {
    for (const named of await namedPeople()) {
      // The held row is the oldest: a batch of one would pick it first.
      const held = await seedNamed(named);
      const free = await history(named.entry, named.entry.days + 1);
      const restriction = await restrict(named.tenant, named.profileId);

      const { count } = await runGenericArchivePass(
        getWorkerRoleSql(),
        descriptorOf(named.entry, 1),
        TENANT,
        new Date(Date.now() - named.entry.days * 86_400_000),
        createLocalArchiveAdapter(archiveRoot),
        "test-1397"
      );

      expect(count).toBe(1);

      const rows = (await getAdminSql().unsafe(
        `SELECT id FROM ${named.entry.table} WHERE archived_at IS NOT NULL`
      )) as { id: string }[];

      expect(rows.map((row) => row.id)).toEqual([free]);
      expect(await present(named.entry.table, [held])).toEqual([held]);

      await withdraw(restriction);
      await run();
    }
  });

  workerTest("a row copied before the request is not deleted", async () => {
    for (const named of await namedPeople()) {
      const old = await seedNamed(named);

      await runGenericArchivePass(
        getWorkerRoleSql(),
        descriptorOf(named.entry),
        TENANT,
        new Date(Date.now() - named.entry.days * 86_400_000),
        createLocalArchiveAdapter(archiveRoot),
        "test-1397"
      );
      const restriction = await restrict(named.tenant, named.profileId);

      expect((await run()).descriptorFailures).toEqual([]);
      expect(await present(named.entry.table, [old])).toEqual([old]);

      await withdraw(restriction);
    }
  });

  workerTest(
    "a copy waits for a restriction being recorded in the platform tenant",
    async () => {
      const transitions = HISTORIES[1]!;
      const operator = await person(PLATFORM);
      const held = await history(transitions, transitions.days + 1, TENANT, {
        actor_tenant_id: `'${PLATFORM}'`,
        actor_tenant_user_id: `'${operator.userId}'`
      });
      const inserted = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      const recorder = getAdminSql().begin(async (tx) => {
        await lockTenantRetentionExclusive(tx, PLATFORM);
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          INSERT INTO awcms_processing_restrictions
            (tenant_id, profile_id, received_at, request_note, recorded_by)
          VALUES (${PLATFORM}, ${operator.profileId}, now(),
                  'Asked by letter.', gen_random_uuid())
        `;
        inserted.resolve();
        await commit.promise;
      });
      await Promise.race([inserted.promise, recorder]);

      const pass = runGenericArchivePass(
        getWorkerRoleSql(),
        descriptorOf(transitions),
        TENANT,
        new Date(Date.now() - transitions.days * 86_400_000),
        createLocalArchiveAdapter(archiveRoot),
        "test-1397"
      );

      try {
        await lockWaiter();
      } finally {
        commit.resolve();
        await Promise.allSettled([recorder, pass]);
      }

      expect((await pass).count).toBe(0);
      expect(await marked(transitions.table)).toBe(0);
      expect(await present(transitions.table, [held])).toEqual([held]);
    }
  );

  workerTest(
    "an account whose person cannot be found keeps the row",
    async () => {
      const replays = HISTORIES[2]!;
      const unknown = await history(replays, replays.days + 1, TENANT, {
        requested_by: uuid
      });

      expect(await plan(replays)).toMatchObject({ heldCount: 1 });
      await run();

      expect(await present(replays.table, [unknown])).toEqual([unknown]);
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
