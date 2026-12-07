/**
 * Issue #1697 (epic #1397, owner decision of 6 Dec 2026): the search index
 * (`awcms_site_search_documents`) is DERIVED, follows its source and has no
 * clock of its own. It is answered by a reasoned refusal in `site_search`,
 * never by an age-based purge.
 *
 * Pure: reads the module registry, `sql/064` and the module's sources.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  collectBoundedByDesign,
  collectDescribedTables,
  collectTables,
  TABLES_PREDATING_THE_RULE
} from "../scripts/data-lifecycle-table-coverage-check";
import { loadMigrations } from "../scripts/lib/migrations";
import { listModules } from "../src/modules";

const TABLE = "awcms_site_search_documents";
const ROOT = join(import.meta.dir, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : []
  );
}

describe("site search index: derived, follows its source, said out loud", () => {
  test("the table is answered by site_search's reasoned refusal", () => {
    const search = listModules().find(
      (module) => module.key === "site_search"
    )!;
    const entry = search.exemptions?.boundedByDesign?.find(
      (candidate) => candidate.table === TABLE
    );

    expect(entry).toBeDefined();
    expect(entry!.reason).toContain("Issue #1697");
    expect(entry!.reason).toContain("FOLLOWS ITS SOURCE");

    const merged = collectBoundedByDesign(collectTables());

    expect(merged.problems).toEqual([]);
    expect(merged.entries.map((candidate) => candidate.table)).toContain(TABLE);
  });

  test("it has left the legacy ledger and has no age-based descriptor", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
    expect(collectDescribedTables()).not.toContain(TABLE);
  });

  test("every DELETE is keyed by the source, never by age", () => {
    const deletes: string[] = [];

    for (const dir of ["src", "scripts"]) {
      for (const file of sources(join(ROOT, dir))) {
        const text = readFileSync(file, "utf8");

        for (const match of text.matchAll(
          /DELETE\s+FROM\s+awcms_site_search_documents([\s\S]{0,420})/gi
        )) {
          deletes.push(match[1]!.split("RETURNING")[0]!.split("`;")[0]!);
        }
      }
    }

    // Exactly three: one resource (archive/delete/unpublish), the rebuild of a
    // tenant's registered sources, and the reconcile sweep of documents whose
    // source row is gone.
    expect(deletes.length).toBe(3);
    expect(deletes.filter((sql) => sql.includes("resource_id =")).length).toBe(
      1
    );
    expect(
      deletes.filter((sql) => sql.includes("source_key = ANY(")).length
    ).toBe(1);
    expect(deletes.filter((sql) => sql.includes("NOT EXISTS")).length).toBe(1);

    for (const sql of deletes) {
      expect(sql).toContain("tenant_id =");
      expect(sql).not.toMatch(
        /created_at|indexed_at|updated_at|source_updated_at|interval/i
      );
    }
  });

  test("the ceiling and the public-only claim rest on sql/064", () => {
    const migration = loadMigrations().find((file) =>
      file.name.startsWith("064_")
    )!;
    const sql = migration.sql.replace(/--.*$/gm, "");

    expect(sql).toMatch(
      /CHECK\s*\(\s*privacy_classification\s*=\s*'public'\s*\)/
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS awcms_site_search_documents_dedup\s+ON awcms_site_search_documents \(tenant_id, source_key, resource_id, locale\)/
    );
  });
});
