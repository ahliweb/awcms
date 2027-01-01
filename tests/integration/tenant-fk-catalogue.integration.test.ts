import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  CASCADE_EXCEPTIONS,
  CATALOGUE_FKS_SQL,
  CATALOGUE_TABLES_SQL,
  CROSS_OWNER_FK_PAIRS,
  SINGLE_COLUMN_LEDGER_KEYS,
  findCatalogueProblems,
  type CatalogueFk,
  type CatalogueInput,
  type CatalogueTable
} from "../../scripts/lib/tenant-fk-catalogue";
import {
  TABLE_OWNERS,
  TABLE_OWNERSHIP_REGISTRY
} from "../../scripts/lib/table-ownership-registry";
import {
  DOCUMENTED_EXCEPTIONS,
  INFRASTRUCTURE_OWNER,
  TOOLING_OWNER,
  collectTableWrites
} from "../../scripts/table-write-ownership-check";
import { listModules } from "../../src/modules";
import {
  getAdminSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

/** Module owners that write a table with a literal statement (exceptions removed). */
async function literalModuleWriters(): Promise<Map<string, string[]>> {
  const moduleKeys = new Set(listModules().map((module) => module.key));
  const writers = new Map<string, string[]>();

  for (const write of await collectTableWrites()) {
    const excused = DOCUMENTED_EXCEPTIONS.some(
      (entry) =>
        entry.table === write.table && entry.excusedOwner === write.owner
    );

    if (excused || !moduleKeys.has(write.owner)) {
      continue;
    }

    const owners = writers.get(write.table) ?? [];

    if (!owners.includes(write.owner)) {
      owners.push(write.owner);
    }

    writers.set(write.table, owners);
  }

  return writers;
}

suite("tenant FK catalogue gate (G1, #1747)", () => {
  let tables: CatalogueTable[] = [];
  let fks: CatalogueFk[] = [];
  let input: CatalogueInput;

  beforeAll(async () => {
    await setupIntegrationDatabase();
    const sql = getAdminSql();

    tables = (await sql.unsafe(CATALOGUE_TABLES_SQL)) as CatalogueTable[];
    fks = (await sql.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];
    input = {
      tables,
      fks,
      owners: TABLE_OWNERS,
      registry: TABLE_OWNERSHIP_REGISTRY,
      moduleKeys: new Set(listModules().map((module) => module.key)),
      nonModuleOwners: new Set([INFRASTRUCTURE_OWNER, TOOLING_OWNER]),
      literalWriters: await literalModuleWriters(),
      singleColumnLedger: SINGLE_COLUMN_LEDGER_KEYS,
      crossOwnerPairs: new Set(CROSS_OWNER_FK_PAIRS),
      cascadeExceptions: CASCADE_EXCEPTIONS
    };
  }, 120_000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("the catalog is non-trivial (the gate is not vacuous)", () => {
    expect(tables.length).toBeGreaterThan(200);
    expect(fks.length).toBeGreaterThan(500);
    expect(tables.filter((table) => table.tenantScoped).length).toBeGreaterThan(
      200
    );
  });

  test("every table has a module owner and every foreign key is catalogued", () => {
    expect(findCatalogueProblems(input)).toEqual([]);
  });

  // The mutations below run against the REAL catalog, so a green first test
  // cannot be a gate that matches nothing.
  test("mutation: a table without an owner turns the gate red", () => {
    const [victim] = [...TABLE_OWNERS.keys()];
    const owners = new Map(TABLE_OWNERS);

    owners.delete(victim!);

    expect(
      findCatalogueProblems({ ...input, owners }).some((p) =>
        p.includes(`table ${victim}`)
      )
    ).toBe(true);
  });

  test("mutation: an unrecorded cross-owner foreign key pair turns the gate red", () => {
    const [removed, ...rest] = CROSS_OWNER_FK_PAIRS;

    expect(removed).toBeDefined();
    expect(
      findCatalogueProblems({ ...input, crossOwnerPairs: new Set(rest) }).some(
        (p) => p.includes(removed!)
      )
    ).toBe(true);
  });

  test("mutation: dropping a cascade exception turns the gate red", () => {
    expect(
      findCatalogueProblems({
        ...input,
        cascadeExceptions: CASCADE_EXCEPTIONS.slice(1)
      }).some((p) => p.includes("ON DELETE CASCADE across owners"))
    ).toBe(true);
  });

  test("mutation: an unrecorded single-column tenant key turns the gate red", () => {
    const ledger = [...SINGLE_COLUMN_LEDGER_KEYS];

    expect(ledger.length).toBeGreaterThan(0);
    expect(
      findCatalogueProblems({
        ...input,
        singleColumnLedger: new Set(ledger.slice(1))
      }).some((p) => p.includes(ledger[0]!))
    ).toBe(true);
  });

  // Real DDL, real catalog: the probe table exists only inside a transaction
  // that is ALWAYS rolled back (a sentinel is thrown), so no other suite or
  // shard ever sees it.
  const ROLLBACK = new Error("rollback-probe");

  async function withProbe(
    ddl: string,
    owner: string | null
  ): Promise<string[]> {
    let found: string[] = [];

    try {
      await getAdminSql().begin(async (tx) => {
        await tx.unsafe(ddl);
        const liveTables = (await tx.unsafe(
          CATALOGUE_TABLES_SQL
        )) as CatalogueTable[];
        const liveFks = (await tx.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];
        const owners = new Map(TABLE_OWNERS);

        if (owner !== null) {
          owners.set("awcms_zz_probe_child", owner);
        }

        found = findCatalogueProblems({
          ...input,
          tables: liveTables,
          fks: liveFks,
          owners,
          registry:
            owner === null
              ? TABLE_OWNERSHIP_REGISTRY
              : { ...TABLE_OWNERSHIP_REGISTRY, [owner]: [] }
        });

        throw ROLLBACK;
      });
    } catch (error) {
      if (error !== ROLLBACK) {
        throw error;
      }
    }

    return found;
  }

  test("mutation: a NEW tenant table with a single-column key to a tenant table and no owner is refused", async () => {
    const problems = await withProbe(
      `CREATE TABLE awcms_zz_probe_child (
         id uuid PRIMARY KEY,
         tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
         profile_id uuid REFERENCES awcms_profiles (id)
       )`,
      null
    );

    expect(
      problems.some((p) =>
        p.includes(
          "table awcms_zz_probe_child (tenant-scoped) has no module owner"
        )
      )
    ).toBe(true);
    expect(
      problems.some((p) =>
        p.includes("awcms_zz_probe_child.profile_id -> awcms_profiles(id)")
      )
    ).toBe(true);
  });

  test("mutation: a NEW composite key to another owner needs its owner pair recorded", async () => {
    const problems = await withProbe(
      `CREATE TABLE awcms_zz_probe_child (
         id uuid PRIMARY KEY,
         tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
         user_id uuid,
         FOREIGN KEY (tenant_id, user_id)
           REFERENCES awcms_tenant_users (tenant_id, id)
       )`,
      // An owner with no pair to identity_access yet.
      "theming"
    );
    const own = problems.filter((p) => p.includes("awcms_zz_probe_child"));

    // Composite and tenant-safe: no key-shape finding, only the coupling one.
    expect(own).toHaveLength(1);
    expect(own[0]).toContain("theming -> identity_access");
  });

  test("mutation: a NEW cross-owner ON DELETE CASCADE needs a reasoned exception", async () => {
    const problems = await withProbe(
      `CREATE TABLE awcms_zz_probe_child (
         id uuid PRIMARY KEY,
         tenant_id uuid NOT NULL REFERENCES awcms_tenants (id) ON DELETE CASCADE,
         user_id uuid,
         FOREIGN KEY (tenant_id, user_id)
           REFERENCES awcms_tenant_users (tenant_id, id) ON DELETE CASCADE
       )`,
      "sync_storage"
    );

    expect(
      problems.filter(
        (p) =>
          p.includes("awcms_zz_probe_child") &&
          p.includes("ON DELETE CASCADE across owners")
      )
    ).toHaveLength(2);
  });

  test("the probe leaves nothing behind", async () => {
    await withProbe(`CREATE TABLE awcms_zz_probe_child (id uuid)`, null);
    const rows = await getAdminSql().unsafe(
      `SELECT 1 FROM pg_class WHERE relname = 'awcms_zz_probe_child'`
    );

    expect(rows.length).toBe(0);
  });
});
