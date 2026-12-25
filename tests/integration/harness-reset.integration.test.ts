/**
 * The two things that the harness repeats most: the reset between tests and
 * the new database for every file (Issue #2227).
 *
 * `resetDatabase()` runs before nearly every test in this folder. Every suite
 * therefore assumes its end state: empty tables whose heap order is the
 * insertion order, planner estimates of a new table, identity columns that
 * start again at 1. And its cost counts thousands of times: rewriting the
 * storage of every table, filled or not, took most of the suite's time.
 *
 * Skipped unless `DATABASE_URL` is set (see harness.ts, "GATING").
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
  getHandlerDatabaseClient,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  turnOnAutovacuum
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

type Storage = {
  name: string;
  file: string;
  pages: number;
  toastPages: number;
  indexPages: number;
  statistics: number;
  columnStatistics: number;
};

/** Every table the reset empties: its storage file, its size, its largest index and the planner statistics of it and its indexes. */
async function runtimeTables(): Promise<Storage[]> {
  return (await getAdminSql()`
    SELECT relname AS name, relfilenode::text AS file,
           (pg_relation_size(oid) / 8192)::int AS pages,
           (coalesce(pg_relation_size(nullif(reltoastrelid, 0)), 0) / 8192)::int AS "toastPages",
           (indexes.bytes / 8192)::int AS "indexPages",
           greatest(reltuples, indexes.tuples)::int AS statistics,
           (
             SELECT count(*) FROM pg_statistic
             WHERE starelid = pg_class.oid OR starelid = ANY (indexes.oids)
           )::int AS "columnStatistics"
    FROM pg_class, LATERAL (
      SELECT coalesce(max(pg_relation_size(i.oid)), 0) AS bytes,
             max(i.reltuples) AS tuples, array_agg(i.oid) AS oids
      FROM pg_index JOIN pg_class i ON i.oid = indexrelid
      WHERE indrelid = pg_class.oid
    ) AS indexes
    WHERE relnamespace = 'public'::regnamespace
      AND relkind = 'r'
      AND relname LIKE 'awcms\\_%'
      AND relname NOT IN ('awcms_schema_migrations', 'awcms_permissions',
                          'awcms_email_worker_categories',
                          'awcms_workflow_resource_retention')
    ORDER BY relname
  `) as Storage[];
}

/** Two index pages: a new GIN index, or a B-tree index with its first row. */
async function expectEverythingAsNew(): Promise<void> {
  const notNew = (await runtimeTables()).filter(
    (table) =>
      table.pages > 0 ||
      table.toastPages > 0 ||
      table.indexPages > 2 ||
      table.statistics >= 0 ||
      table.columnStatistics > 0
  );
  expect(notNew).toEqual([]);
}

const SEEDED = [
  "awcms_booking_service_offerings",
  "awcms_domain_events",
  "awcms_offices",
  "awcms_tenants"
];

async function insertTenant(sql: Bun.SQL, code: string): Promise<string> {
  const rows = (await sql`
    INSERT INTO awcms_tenants (tenant_code, tenant_name)
    VALUES (${code}, 'Reset test') RETURNING id
  `) as { id: string }[];
  return rows[0]!.id;
}

/**
 * A tenant, offices that point at it and at each other and fill more than one
 * index page, a row in a table with an index on an expression, and an event
 * with a payload too long for its row.
 */
async function seed(): Promise<{ sequence: string }> {
  const admin = getAdminSql();
  const tenantId = await insertTenant(admin, "reset-seed");
  const head = (await admin`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${tenantId}, 'HQ', 'Head office') RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name, office_type, parent_office_id)
    SELECT ${tenantId}, 'B' || n, 'Branch', 'branch', ${head[0]!.id}
    FROM generate_series(1, 400) AS n
  `;
  await admin`
    INSERT INTO awcms_booking_service_offerings
      (tenant_id, code, name, granularity, min_nights, max_nights)
    VALUES (${tenantId}, 'ROOM', 'Room', 'stay', 1, 1)
  `;
  const events = (await admin`
    INSERT INTO awcms_domain_events
      (tenant_id, event_type, event_version, aggregate_type, aggregate_id, order_key, producer_module, payload)
    SELECT ${tenantId}, 'awcms.reset-test.sample.recorded', '1.0', 'sample', gen_random_uuid(), 'k', 'reset_test',
           jsonb_build_object('text', string_agg(md5(n::text), ''))
    FROM generate_series(1, 400) AS n
    RETURNING event_sequence::text AS sequence
  `) as { sequence: string }[];
  return { sequence: events[0]!.sequence };
}

suite("resetDatabase()", () => {
  beforeAll(setupIntegrationDatabase);
  afterAll(teardownIntegrationDatabase);
  beforeEach(resetDatabase);

  test("leaves every runtime table as a new one: no rows, no pages, no grown index, no planner statistics", async () => {
    await seed();
    await getAdminSql().unsafe(`ANALYZE ${SEEDED.join(", ")}`);
    const filled = (await runtimeTables()).filter((table) => table.pages > 0);
    expect(filled.map((table) => table.name)).toEqual(SEEDED);
    expect(filled.some((table) => table.toastPages > 0)).toBe(true);
    expect(filled.some((table) => table.indexPages > 2)).toBe(true);
    expect(filled.every((table) => table.columnStatistics > 0)).toBe(true);
    const onIndexes = (await getAdminSql()`
      SELECT count(*)::int AS n FROM pg_statistic
      JOIN pg_index ON indexrelid = starelid
      WHERE indrelid = 'awcms_booking_service_offerings'::regclass
    `) as { n: number }[];
    expect(onIndexes[0]!.n).toBeGreaterThan(0);

    await resetDatabase();

    await expectEverythingAsNew();
  });

  test("forgets the statistics of tables that were analyzed while they were empty", async () => {
    await seed();
    await resetDatabase();
    // An emptied index keeps its root page: this records pages without rows.
    await getAdminSql().unsafe(`ANALYZE ${SEEDED.join(", ")}`);
    const analyzed = (await runtimeTables()).filter(
      (table) => table.statistics === 0
    );
    expect(analyzed.length).toBeGreaterThan(0);

    await resetDatabase();

    await expectEverythingAsNew();
  });

  test("starts identity columns again at 1", async () => {
    expect((await seed()).sequence).toBe("1");
    await resetDatabase();
    expect((await seed()).sequence).toBe("1");
  });

  test("keeps what the migrations own", async () => {
    const count = async () =>
      (await getAdminSql()`
        SELECT (SELECT count(*) FROM awcms_schema_migrations)::int AS migrations,
               (SELECT count(*) FROM awcms_permissions)::int AS permissions
      `) as { migrations: number; permissions: number }[];
    const before = await count();
    expect(before[0]!.migrations).toBeGreaterThan(0);
    expect(before[0]!.permissions).toBeGreaterThan(0);

    await seed();
    await resetDatabase();

    expect(await count()).toEqual(before);
  });

  test("does not rewrite the tables that hold nothing", async () => {
    const files = async () =>
      new Map((await runtimeTables()).map((table) => [table.name, table.file]));
    const rewrittenByOneReset = async () => {
      const before = await files();
      await seed();
      await resetDatabase();
      const after = await files();
      return [...before].filter(([name, file]) => after.get(name) !== file);
    };

    // A snapshot of another session, such as an autovacuum worker on a system
    // catalog, makes one reset rewrite everything. That is right, but rare.
    let rewritten = await rewrittenByOneReset();
    for (let more = 0; more < 2 && rewritten.length > 0; more++) {
      rewritten = await rewrittenByOneReset();
    }
    expect(rewritten).toEqual([]);
  });

  test("waits for a transaction that a previous test left open", async () => {
    const admin = getAdminSql();
    const written = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const open = admin.begin(async (tx) => {
      await insertTenant(tx, "reset-late");
      written.resolve();
      await finish.promise;
    });
    await written.promise;

    const reset = resetDatabase();
    const deadline = Date.now() + 20_000;
    let waiting = 0;
    while (waiting === 0 && Date.now() < deadline) {
      const rows = (await admin`
        SELECT count(*)::int AS n FROM pg_locks l
        JOIN pg_database d ON d.oid = l.database
        WHERE NOT l.granted AND d.datname = current_database()
      `) as { n: number }[];
      waiting = rows[0]!.n;
    }
    finish.resolve();
    await open;
    await reset;

    expect(waiting).toBeGreaterThan(0);
    await expectEverythingAsNew();
  });

  test("reaches the same state while an older snapshot is still in use", async () => {
    const admin = getAdminSql();
    const ready = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    // Rows deleted after this snapshot was taken cannot be vacuumed away.
    const reader = admin.begin(
      "ISOLATION LEVEL REPEATABLE READ",
      async (tx) => {
        await tx`SELECT count(*) FROM awcms_schema_migrations`;
        ready.resolve();
        await finish.promise;
      }
    );
    await ready.promise;

    try {
      await seed();
      await resetDatabase();
      await expectEverythingAsNew();
    } finally {
      finish.resolve();
      await reader;
    }
  });

  test("reaches the same state after a large load", async () => {
    const admin = getAdminSql();
    const tenantId = await insertTenant(admin, "reset-large");
    await admin`
      INSERT INTO awcms_offices (tenant_id, office_code, office_name)
      SELECT ${tenantId}, 'L' || n, repeat(md5(n::text), 30)
      FROM generate_series(1, 12000) AS n
    `;
    const offices = (await runtimeTables()).find(
      (table) => table.name === "awcms_offices"
    );
    expect(offices!.pages).toBeGreaterThan(1024);

    await resetDatabase();

    await expectEverythingAsNew();
  });
});

suite("setupIntegrationDatabase()", () => {
  beforeAll(setupIntegrationDatabase);
  afterAll(teardownIntegrationDatabase);

  /** Asked through the handler pool: its database stays when a file's database is dropped. */
  const ownerRoles = async () =>
    (await getHandlerDatabaseClient()`
      SELECT rolcanlogin AS login, rolsuper AS superuser FROM pg_roles
      WHERE rolname = ${`awcms_it_owner_${process.pid}`}
    `) as { login: boolean; superuser: boolean }[];

  /** When the migrations ran; running them again would give later times. */
  const ledger = async () =>
    (await getAdminSql()`
      SELECT count(*)::int AS files, max(executed_at)::text AS last
      FROM awcms_schema_migrations
    `) as { files: number; last: string }[];

  test("leaves the planner statistics to the tests: no table has autovacuum, until a benchmark turns it on", async () => {
    const tables = async () =>
      (await getAdminSql()`
        SELECT count(*)::int AS all, count(*) FILTER (
          WHERE coalesce('autovacuum_enabled=false' = ANY (reloptions), false)
        )::int AS off
        FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      `) as { all: number; off: number }[];
    const before = (await tables())[0]!;
    expect(before.all).toBeGreaterThan(0);
    expect(before.off).toBe(before.all);

    await turnOnAutovacuum();

    expect((await tables())[0]!.off).toBe(0);
  });

  test("gives the next file a new copy of the migrated database, without migrating again", async () => {
    const before = await ledger();
    expect(before[0]!.files).toBeGreaterThan(0);
    await seed();
    await getAdminSql().unsafe(
      "CREATE TABLE awcms_reset_test_leftover (id int); DROP TABLE awcms_permissions CASCADE"
    );

    await teardownIntegrationDatabase();
    expect(await ownerRoles()).toEqual([{ login: false, superuser: false }]);
    await setupIntegrationDatabase();
    expect(await ownerRoles()).toEqual([{ login: true, superuser: false }]);

    const tables = (await getAdminSql()`
      SELECT to_regclass('awcms_reset_test_leftover')::text AS leftover,
             to_regclass('awcms_permissions')::text AS permissions,
             (SELECT count(*) FROM awcms_offices)::int AS offices
    `) as { leftover: string | null; permissions: string; offices: number }[];
    expect(tables).toEqual([
      { leftover: null, permissions: "awcms_permissions", offices: 0 }
    ]);
    expect(await ledger()).toEqual(before);
  });
});
