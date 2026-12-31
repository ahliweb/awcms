/**
 * Integration tests for `idn_admin_regions` (ADR-0046, migrations sql/080 +
 * sql/081) against a real PostgreSQL under the ephemeral-database harness.
 * These prove the claims a typecheck cannot:
 *
 *   1. The two tables really are GLOBAL — no `tenant_id` column, RLS not
 *      forced — because that is a deliberate exception to this repo's default
 *      and would otherwise be indistinguishable from an oversight.
 *   2. "Only one dataset can be active" is enforced by the DATABASE (the partial
 *      unique index), not by application code a second connection could race.
 *   3. Import → activate → rollback works end to end on real rows, and rollback
 *      restores the PREVIOUS version rather than re-importing anything.
 *   4. Lookup resolves the active dataset by default, honours tier/parent/search
 *      filters, paginates by keyset, and reports "no active dataset" as a reason
 *      rather than an indistinguishable empty list.
 *
 * Skipped unless a real database is configured (see tests/integration/harness.ts).
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleUrlForDatabase,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated,
  workerRoleUrlForDatabase
} from "./harness";
import {
  runImportCommand,
  writeImportFixture
} from "../support/idn-regions-import-fixture";
import {
  commitDatasetImport,
  deriveDatasetCode,
  deriveRejectedDatasetCode,
  planDatasetImport,
  recordRejectedImport,
  type DatasetImportPlan
} from "../../src/modules/idn-admin-regions/application/dataset-import";
import {
  activateDataset,
  DatasetLifecycleError,
  getActiveDataset,
  listDatasets,
  rollbackActiveDataset
} from "../../src/modules/idn-admin-regions/application/dataset-lifecycle";
import {
  getRegionByCode,
  queryRegions
} from "../../src/modules/idn-admin-regions/application/region-lookup";
import { normalizeRegionRows } from "../../src/modules/idn-admin-regions/domain/region-normalization";

const suite = integrationEnabled ? describe : describe.skip;

/**
 * Runs a service function against the pooled admin connection.
 *
 * Deliberately NOT `sql.begin(...)`: no other integration test in this repo
 * opens an explicit transaction, and doing so here starved the 4-connection
 * admin pool — the run hung with every connection idle after COMMIT. What these
 * tests are proving is behaviour and DATABASE-level constraints (the partial
 * unique index, the grants, the absence of RLS), none of which need the caller
 * to hold a transaction. Import atomicity is a property of the production path,
 * where the job opens the transaction.
 */
function asTx<T>(
  sql: Bun.SQL,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return fn(sql as unknown as Bun.TransactionSQL);
}

/** A miniature but STRUCTURALLY complete hierarchy: all four tiers, real codes. */
const SAMPLE_ROWS = [
  { code: "11", name: "Aceh", lineNumber: 1 },
  { code: "11.01", name: "Kabupaten Aceh Selatan", lineNumber: 2 },
  { code: "11.01.01", name: "Bakongan", lineNumber: 3 },
  { code: "11.01.01.2001", name: "Keude Bakongan", lineNumber: 4 },
  { code: "11.01.01.2002", name: "Ujong Mangki", lineNumber: 5 },
  { code: "31", name: "Daerah Khusus Ibukota Jakarta", lineNumber: 6 },
  { code: "31.71", name: "Kota Administrasi Jakarta Pusat", lineNumber: 7 },
  { code: "31.71.01", name: "Gambir", lineNumber: 8 },
  { code: "31.71.01.1001", name: "Gambir", lineNumber: 9 }
];

/**
 * A genuinely invalid upstream dump (Issue #768) — one region CODE repeated
 * with a different name, the exact "the dataset contradicts itself about a
 * real place" case `wilayah-dump-parser.ts` flags as `duplicateCodes`. Written
 * to a throwaway directory and run through the REAL `planDatasetImport` (file
 * read, checksum, manifest match, parse, normalize, tier check) rather than a
 * hand-built plan object, so this proves the production path, not a
 * simulation of it.
 */
async function writeInvalidDumpFixture(): Promise<{
  rootDir: string;
  dumpPath: string;
  manifestPath: string;
}> {
  const rootDir = await mkdtemp(
    path.join(tmpdir(), "idn-regions-rejected-test-")
  );
  const dumpRelativePath = "data/idn-admin-regions/wilayah-test.sql";
  const manifestRelativePath = "data/idn-admin-regions/manifest.json";

  const dumpText = [
    "-- test fixture: duplicate region code (Issue #768)",
    "('11','Aceh'),",
    "('11.01','Kabupaten Aceh Selatan'),",
    "('11.01','Kabupaten Aceh Selatan Duplicate'),",
    "('11.01.01','Bakongan'),",
    "('11.01.01.2001','Keude Bakongan');"
  ].join("\n");

  await mkdir(path.join(rootDir, "data/idn-admin-regions"), {
    recursive: true
  });
  await writeFile(path.join(rootDir, dumpRelativePath), dumpText, "utf8");

  const fileSha256 = createHash("sha256").update(dumpText).digest("hex");

  await writeFile(
    path.join(rootDir, manifestRelativePath),
    JSON.stringify({
      upstream: { commit: "test0000000000000000000000000000000000" },
      files: [
        {
          path: "wilayah-test.sql",
          sha256: fileSha256,
          decreeReference: "Test Decree"
        }
      ]
    }),
    "utf8"
  );

  return {
    rootDir,
    dumpPath: dumpRelativePath,
    manifestPath: manifestRelativePath
  };
}

function planFor(suffix: string): DatasetImportPlan {
  const { regions } = normalizeRegionRows(SAMPLE_ROWS);
  const countsByType: Record<string, number> = {};
  for (const region of regions) {
    countsByType[region.regionType] =
      (countsByType[region.regionType] ?? 0) + 1;
  }

  return {
    datasetCode: deriveDatasetCode(`commit${suffix}`, `sha256${suffix}`),
    sourceFile:
      "data/idn-admin-regions/upstream/cahyadsn-wilayah/db/wilayah.sql",
    sourceFileSha256: `sha256${suffix}`,
    sourceCommitSha: `commit${suffix}`,
    decreeReference: "Kepmendagri No 300.2.2-2138 Tahun 2025",
    rowCount: regions.length,
    countsByType,
    errors: [],
    regions
  };
}

suite("idn_admin_regions (real PostgreSQL)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    const sql = getAdminSql();
    await sql.unsafe("DELETE FROM awcms_idn_admin_regions");
    await sql.unsafe("DELETE FROM awcms_idn_region_datasets");
  });

  test("both tables are GLOBAL: no tenant_id column, no forced RLS", async () => {
    const sql = getAdminSql();

    const columns = (await sql.unsafe(`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name = 'tenant_id'
        AND table_name IN ('awcms_idn_region_datasets', 'awcms_idn_admin_regions')
    `)) as { table_name: string }[];

    expect(columns).toEqual([]);

    const rls = (await sql.unsafe(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN ('awcms_idn_region_datasets', 'awcms_idn_admin_regions')
    `)) as {
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }[];

    expect(rls).toHaveLength(2);
    for (const row of rls) {
      expect(row.relrowsecurity).toBe(false);
      expect(row.relforcerowsecurity).toBe(false);
    }
  });

  test("neither runtime role may DELETE — a dataset is superseded, never deleted", async () => {
    const sql = getAdminSql();

    const grants = (await sql.unsafe(`
      SELECT grantee, privilege_type, table_name
      FROM information_schema.role_table_grants
      WHERE table_name IN ('awcms_idn_region_datasets', 'awcms_idn_admin_regions')
        AND grantee IN ('awcms_app', 'awcms_worker')
    `)) as { grantee: string; privilege_type: string; table_name: string }[];

    expect(grants.some((grant) => grant.privilege_type === "DELETE")).toBe(
      false
    );
    // And the request-path role must not be able to INSERT regions: that path
    // belongs to the worker job alone.
    expect(
      grants.some(
        (grant) =>
          grant.grantee === "awcms_app" &&
          grant.table_name === "awcms_idn_admin_regions" &&
          grant.privilege_type !== "SELECT"
      )
    ).toBe(false);
  });

  test("import writes one dataset plus its regions, landing `validated` (never active)", async () => {
    const sql = getAdminSql();

    const result = await asTx(sql, (tx) =>
      commitDatasetImport(tx, planFor("a"))
    );

    expect(result.rowCount).toBe(SAMPLE_ROWS.length);
    expect(result.status).toBe("validated");
    expect(await getActiveDataset(sql)).toBeNull();

    const rows = (await sql.unsafe(
      "SELECT count(*)::int AS count FROM awcms_idn_admin_regions"
    )) as { count: number }[];
    expect(rows[0]?.count).toBe(SAMPLE_ROWS.length);
  });

  test("the single-active rule is enforced by the database, not by application code", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("b")));

    const datasets = await listDatasets(sql);
    expect(datasets).toHaveLength(2);

    await asTx(sql, (tx) => activateDataset(tx, datasets[0]!.id));

    // Bypassing the service entirely — a raw UPDATE that would create a second
    // active dataset must be rejected by the partial unique index itself.
    //
    // Written as try/catch, NOT `await expect(query).rejects.toThrow()`: a
    // `Bun.SQL` query object is lazy, and handing it to `.rejects` never
    // executed it — the test hung until the timeout killed it rather than
    // failing. Awaiting the query directly is what runs it.
    let violation: unknown;

    try {
      await sql.unsafe(
        `UPDATE awcms_idn_region_datasets SET status = 'active' WHERE id = '${datasets[1]!.id}'`
      );
    } catch (error) {
      violation = error;
    }

    expect(violation).toBeInstanceOf(Error);
    expect(String(violation)).toContain(
      "awcms_idn_region_datasets_single_active"
    );
  });

  test("activation supersedes the previous dataset and is idempotent on repeat", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("b")));

    const [second, first] = await listDatasets(sql);

    const firstActivation = await asTx(sql, (tx) =>
      activateDataset(tx, first!.id)
    );
    expect(firstActivation.changed).toBe(true);

    const repeat = await asTx(sql, (tx) => activateDataset(tx, first!.id));
    expect(repeat.changed).toBe(false);

    const swap = await asTx(sql, (tx) => activateDataset(tx, second!.id));
    expect(swap.supersededId).toBe(first!.id);
    expect((await getActiveDataset(sql))?.id).toBe(second!.id);
  });

  test("rollback restores the previously active dataset without touching its rows", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("b")));

    const [second, first] = await listDatasets(sql);

    await asTx(sql, (tx) => activateDataset(tx, first!.id));
    await asTx(sql, (tx) => activateDataset(tx, second!.id));

    const rolledBack = await asTx(sql, (tx) => rollbackActiveDataset(tx));

    expect(rolledBack.dataset.id).toBe(first!.id);
    expect(rolledBack.rolledBackFromId).toBe(second!.id);

    // Both versions' rows are still present — rollback is a status flip.
    const rows = (await sql.unsafe(
      "SELECT count(*)::int AS count FROM awcms_idn_admin_regions"
    )) as { count: number }[];
    expect(rows[0]?.count).toBe(SAMPLE_ROWS.length * 2);
  });

  test("rollback with no earlier activation refuses instead of guessing", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    const [only] = await listDatasets(sql);
    await asTx(sql, (tx) => activateDataset(tx, only!.id));

    await expect(asTx(sql, (tx) => rollbackActiveDataset(tx))).rejects.toThrow(
      DatasetLifecycleError
    );
  });

  // Issue #914: `activated_at` is `now()` — the instant the activating
  // transaction STARTED — so a fast pair of activations can stamp the active
  // row equal to, or earlier than, the row it superseded. Each case is forced
  // with an UPDATE computed in SQL (no JS Date round trip, which would drop
  // microseconds and could hide the tie).
  for (const [label, skew] of [
    ["equal to", "0 seconds"],
    ["earlier than", "1 second"]
  ] as const) {
    test(`rollback finds the previous dataset when the active one's activated_at is ${label} it`, async () => {
      const sql = getAdminSql();

      await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
      await asTx(sql, (tx) => commitDatasetImport(tx, planFor("b")));

      const [second, first] = await listDatasets(sql);

      await asTx(sql, (tx) => activateDataset(tx, first!.id));
      await asTx(sql, (tx) => activateDataset(tx, second!.id));

      await sql.unsafe(
        `UPDATE awcms_idn_region_datasets
         SET activated_at = (
           SELECT activated_at - $3::interval
           FROM awcms_idn_region_datasets WHERE id = $1
         )
         WHERE id = $2`,
        [first!.id, second!.id, skew]
      );

      const rolledBack = await asTx(sql, (tx) => rollbackActiveDataset(tx));

      expect(rolledBack.dataset.id).toBe(first!.id);
      expect(rolledBack.rolledBackFromId).toBe(second!.id);
      expect((await getActiveDataset(sql))?.id).toBe(first!.id);
    });
  }

  test("lookup defaults to the active dataset and filters by tier, parent, and name", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    const [dataset] = await listDatasets(sql);
    await asTx(sql, (tx) => activateDataset(tx, dataset!.id));

    const provinces = await queryRegions(sql, { level: 1 });
    expect(provinces.items.map((item) => item.code)).toEqual(["11", "31"]);
    expect(provinces.datasetCode).toBe(dataset!.datasetCode);

    const children = await queryRegions(sql, { parentCode: "11.01.01" });
    expect(children.items.map((item) => item.name)).toEqual([
      "Keude Bakongan",
      "Ujong Mangki"
    ]);

    const search = await queryRegions(sql, { search: "jakarta" });
    expect(
      search.items.every((item) => item.name.toLowerCase().includes("jakarta"))
    ).toBe(true);

    const one = await getRegionByCode(sql, "31.71.01.1001");
    expect(one.region?.fullPathName).toBe(
      "Daerah Khusus Ibukota Jakarta, Kota Administrasi Jakarta Pusat, Gambir, Gambir"
    );
    expect(one.region?.localTerm).toBe("Kelurahan");
  });

  test("keyset pagination walks the whole set without repeating or dropping a row", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));
    const [dataset] = await listDatasets(sql);
    await asTx(sql, (tx) => activateDataset(tx, dataset!.id));

    const seen: string[] = [];
    let cursor: string | null = null;

    for (let page = 0; page < 10; page += 1) {
      const result = await queryRegions(sql, { limit: 2, afterCode: cursor });
      seen.push(...result.items.map((item) => item.code));
      cursor = result.nextCursor;
      if (!cursor) break;
    }

    expect(seen).toHaveLength(SAMPLE_ROWS.length);
    expect(new Set(seen).size).toBe(SAMPLE_ROWS.length);
  });

  test("with nothing activated, lookup answers with a REASON rather than a bare empty list", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("a")));

    const result = await queryRegions(sql, {});
    expect(result.items).toEqual([]);
    expect(result.reason).toBe("no_active_dataset");

    const named = await queryRegions(sql, { datasetCode: "does-not-exist" });
    expect(named.reason).toBe("dataset_not_found");
  });

  /**
   * `tx.array(values, "text")` cannot carry a SQL NULL — Bun serialises a JS
   * `null` element into the four-character string `"null"`. Before the
   * sentinel/`NULLIF` pairing in `dataset-import.ts`, a real import of the
   * vendored dump wrote `'null'` into every nullable column: all 38 provinces
   * got `parent_code = 'null'` and all 7,285 districts `local_term = 'null'`,
   * which a lookup screen renders to the reader verbatim.
   *
   * Only a real database can catch this — the defect lives at the serialisation
   * boundary, so it is invisible to a typecheck and to any pure test. Removing
   * either half of the fix turns the first assertion red.
   */
  test("nullable columns land as SQL NULL, never the string 'null'", async () => {
    const sql = getAdminSql();

    await asTx(sql, (tx) => commitDatasetImport(tx, planFor("-nulls")));

    const [counts] = (await sql.unsafe(`
      SELECT
        count(*) FILTER (
          WHERE parent_code = 'null' OR local_term = 'null'
             OR province_code = 'null' OR regency_code = 'null'
             OR district_code = 'null' OR village_code = 'null'
             OR full_path_code = 'null' OR full_path_name = 'null'
        ) AS literal_null_strings,
        count(*) FILTER (WHERE level = 1 AND parent_code IS NULL) AS provinces_without_parent,
        count(*) FILTER (WHERE level = 3 AND local_term IS NULL) AS districts_without_term
      FROM awcms_idn_admin_regions
    `)) as {
      literal_null_strings: string;
      provinces_without_parent: string;
      districts_without_term: string;
    }[];

    expect(Number(counts?.literal_null_strings)).toBe(0);
    // The fixture carries two provinces (Aceh, Jakarta) and two districts
    // (Bakongan, Gambir); asserting the counts rather than "> 0" keeps the test
    // honest if the fixture is ever trimmed.
    expect(Number(counts?.provinces_without_parent)).toBe(2);
    expect(Number(counts?.districts_without_term)).toBe(2);
  });

  /**
   * Issue #768 — `rejected` was declared (sql/080's CHECK, `DatasetStatus`,
   * `statusVariant()`) and written by nothing. These prove the fix RUNS, not
   * just that the source reads correctly:
   *
   *   1. a genuinely invalid dump — run through the real `planDatasetImport`,
   *      not a hand-built plan — lands as exactly one `rejected` row, with
   *      provenance and a non-empty reason, and zero region rows;
   *   2. a previously active dataset is untouched by that failure;
   *   3. re-running the identical bad dump is a no-op on the row: no second
   *      row, no thrown unique-violation.
   */
  describe("Issue #768 — a rejected import is recorded, not just logged", () => {
    let rootDir: string | undefined;

    afterEach(async () => {
      if (rootDir) {
        await rm(rootDir, { recursive: true, force: true });
        rootDir = undefined;
      }
    });

    test("a genuinely invalid dump lands as one `rejected` row, with provenance and a reason, and zero regions", async () => {
      const sql = getAdminSql();
      const fixture = await writeInvalidDumpFixture();
      rootDir = fixture.rootDir;

      const plan = await planDatasetImport(fixture);

      // Driven through the real parser/normalizer: exactly the duplicate-code
      // problem, nothing else (all four tiers are present, so no "missing
      // tier" error; the checksum matches the manifest, so no mismatch error).
      expect(plan.errors).toHaveLength(1);
      expect(plan.errors[0]).toContain("duplicate region code");

      // `commitDatasetImport` must still refuse to write anything for this
      // plan — this is the invariant `recordRejectedImport` must not weaken.
      await expect(
        asTx(sql, (tx) => commitDatasetImport(tx, plan))
      ).rejects.toThrow();

      const result = await recordRejectedImport(sql, plan);
      expect(result.status).toBe("rejected");
      expect(result.inserted).toBe(true);

      const rows = (await sql.unsafe(
        `SELECT status, row_count, rejection_reason, source_repository,
                source_commit_sha, source_file_sha256
         FROM awcms_idn_region_datasets
         WHERE id = $1`,
        [result.datasetId]
      )) as {
        status: string;
        row_count: number;
        rejection_reason: string | null;
        source_repository: string;
        source_commit_sha: string;
        source_file_sha256: string;
      }[];

      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.status).toBe("rejected");
      expect(row.row_count).toBe(0);
      expect(row.rejection_reason).toBeTruthy();
      expect(row.rejection_reason).toContain("duplicate region code");
      expect(row.source_commit_sha).toBe(plan.sourceCommitSha);
      expect(row.source_file_sha256).toBe(plan.sourceFileSha256);
      expect(row.source_repository.length).toBeGreaterThan(0);

      const regionCount = (await sql.unsafe(
        "SELECT count(*)::int AS count FROM awcms_idn_admin_regions"
      )) as { count: number }[];
      expect(regionCount[0]?.count).toBe(0);

      const datasetCount = (await sql.unsafe(
        "SELECT count(*)::int AS count FROM awcms_idn_region_datasets"
      )) as { count: number }[];
      expect(datasetCount[0]?.count).toBe(1);
    });

    test("the previously active dataset stays active and untouched by a rejected import", async () => {
      const sql = getAdminSql();

      await asTx(sql, (tx) => commitDatasetImport(tx, planFor("active")));
      const [good] = await listDatasets(sql);
      await asTx(sql, (tx) => activateDataset(tx, good!.id));

      const fixture = await writeInvalidDumpFixture();
      rootDir = fixture.rootDir;
      const plan = await planDatasetImport(fixture);
      expect(plan.errors.length).toBeGreaterThan(0);

      await recordRejectedImport(sql, plan);

      const active = await getActiveDataset(sql);
      expect(active?.id).toBe(good!.id);
      expect(active?.status).toBe("active");
      expect(active?.rowCount).toBe(good!.rowCount);

      // The good dataset's own regions are untouched — only the rejected
      // dataset's (zero) rows could have changed anything.
      const regionCount = (await sql.unsafe(
        "SELECT count(*)::int AS count FROM awcms_idn_admin_regions"
      )) as { count: number }[];
      expect(regionCount[0]?.count).toBe(SAMPLE_ROWS.length);
    });

    test("re-running the same bad dump does not duplicate the row or throw", async () => {
      const sql = getAdminSql();
      const fixture = await writeInvalidDumpFixture();
      rootDir = fixture.rootDir;

      const plan = await planDatasetImport(fixture);

      const first = await recordRejectedImport(sql, plan);
      expect(first.inserted).toBe(true);

      // Re-running is NOT wrapped in try/catch: a thrown unique-violation here
      // would fail this test with that exception, which is exactly what "does
      // not throw" means to assert.
      const second = await recordRejectedImport(sql, plan);
      expect(second.inserted).toBe(false);
      expect(second.datasetId).toBe(first.datasetId);
      expect(second.datasetCode).toBe(first.datasetCode);

      const rows = (await sql.unsafe(
        `SELECT count(*)::int AS count FROM awcms_idn_region_datasets WHERE dataset_code = $1`,
        [deriveRejectedDatasetCode(plan.datasetCode)]
      )) as { count: number }[];
      expect(rows[0]?.count).toBe(1);
    });

    test("an attempt that fails after the same bytes were imported leaves the imported dataset alone", async () => {
      const sql = getAdminSql();
      const good = planFor("same");

      const imported = await asTx(sql, (tx) => commitDatasetImport(tx, good));
      const rejected = await recordRejectedImport(sql, {
        ...good,
        errors: ["Checksum mismatch"]
      });

      expect(rejected.inserted).toBe(true);
      expect(rejected.datasetId).not.toBe(imported.datasetId);
      expect((await listDatasets(sql)).map((row) => row.status).sort()).toEqual(
        ["rejected", "validated"]
      );
    });

    test("the command records a rejection as awcms_worker, and imports the same dump once the manifest is right", async () => {
      expect(workerRoleActivated).toBe(true);

      const sql = getAdminSql();
      rootDir = await mkdtemp(path.join(tmpdir(), "idn-regions-command-"));
      const run = () =>
        runImportCommand(rootDir!, ["--commit"], {
          DATABASE_URL: appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME),
          WORKER_DATABASE_URL: workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME)
        });

      await writeImportFixture(rootDir, { manifestSha256: "wrong" });
      const rejected = run();

      expect(rejected.exitCode, rejected.output).toBe(1);
      expect(rejected.output).toContain("recorded as rejected dataset");
      expect((await listDatasets(sql)).map((row) => row.status)).toEqual([
        "rejected"
      ]);

      await writeImportFixture(rootDir);
      const imported = run();

      expect(imported.exitCode, imported.output).toBe(0);
      expect(imported.output).toContain("imported dataset");
      expect((await listDatasets(sql)).map((row) => row.status).sort()).toEqual(
        ["rejected", "validated"]
      );
    });
  });
});
