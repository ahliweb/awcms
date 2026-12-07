/**
 * Issue #1691 (epic #1397, owner decision of 6 Dec 2026): the media registry row
 * (`awcms_news_media_objects`, copyright metadata included) FOLLOWS ITS OBJECT
 * and is answered by a reasoned refusal in `media_library`, never by an
 * age-based purge.
 *
 * Pure: reads the module registry and the module's and job's sources.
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
import { listModules } from "../src/modules";

const TABLE = "awcms_news_media_objects";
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

describe("media registry: the row follows its object, said out loud", () => {
  test("the table is answered by media_library's reasoned refusal", () => {
    const media = listModules().find(
      (module) => module.key === "media_library"
    )!;
    const entry = media.exemptions?.boundedByDesign?.find(
      (candidate) => candidate.table === TABLE
    );

    expect(entry).toBeDefined();
    expect(entry!.reason).toContain("Issue #1691");
    expect(entry!.reason).toContain("FOLLOWS that object");

    const merged = collectBoundedByDesign(collectTables());

    expect(merged.problems).toEqual([]);
    expect(merged.entries.map((candidate) => candidate.table)).toContain(TABLE);
  });

  test("it has left the legacy ledger and has no age-based descriptor", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
    expect(collectDescribedTables()).not.toContain(TABLE);
  });

  test("every DELETE is keyed by one row and a state, never by age alone", () => {
    const deletes: string[] = [];

    for (const dir of ["src", "scripts"]) {
      for (const file of sources(join(ROOT, dir))) {
        const text = readFileSync(file, "utf8");

        for (const match of text.matchAll(
          /DELETE\s+FROM\s+awcms_news_media_objects([\s\S]{0,260})/gi
        )) {
          deletes.push(match[1]!.split("RETURNING")[0]!);
        }
      }
    }

    // Exactly two: the reconcile job's TTL purge of a session that never
    // completed, and the administrator's purge of ONE soft-deleted object.
    expect(deletes.length).toBe(2);

    const ttl = deletes.find((sql) => sql.includes("status = 'failed'"))!;
    const purge = deletes.find((sql) =>
      sql.includes("deleted_at IS NOT NULL")
    )!;

    expect(ttl).toBeDefined();
    expect(ttl).toContain("AND id =");
    expect(ttl).toContain("created_at <");
    expect(purge).toBeDefined();
    expect(purge).toContain("AND id =");
    expect(purge).not.toMatch(/created_at|now\(\)|interval/i);
  });
});
