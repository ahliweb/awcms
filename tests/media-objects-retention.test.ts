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

describe("media registry: the row follows its object, except once soft-deleted for 180 days", () => {
  test("the table is answered by media_library's delegated descriptor, not an age-based generic one", () => {
    const media = listModules().find(
      (module) => module.key === "media_library"
    )!;
    const descriptor = media.dataLifecycle?.find(
      (candidate) => candidate.tableName === TABLE
    );

    expect(descriptor).toBeDefined();
    // `generic` would delete by age alone: live, attached media included.
    expect(descriptor!.executionMode).toBe("delegated");
    expect(descriptor!.cursorColumn).toBe("deleted_at");
    expect(descriptor!.deletion.rationale).toContain("follows its object");
    expect(descriptor!.deletion.rationale).toContain("never deleted");
    // The reasoned refusal of #1691 is replaced, not kept beside it.
    expect(
      (media.exemptions?.boundedByDesign ?? []).map((entry) => entry.table)
    ).not.toContain(TABLE);
    expect(collectBoundedByDesign(collectTables()).problems).toEqual([]);
    expect(collectDescribedTables()).toContain(TABLE);
  });

  test("it is not in the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
  });

  test("every DELETE is keyed by a state, and only the registry purge goes by age", () => {
    const deletes: string[] = [];

    for (const dir of ["src", "scripts"]) {
      for (const file of sources(join(ROOT, dir))) {
        // The readiness probe deletes inside a transaction it always rolls back.
        if (file.endsWith("security-readiness.ts")) continue;

        const text = readFileSync(file, "utf8");

        for (const match of text.matchAll(
          /DELETE\s+FROM\s+awcms_news_media_objects([\s\S]{0,1400})/gi
        )) {
          deletes.push(match[1]!.split("RETURNING")[0]!);
        }
      }
    }

    // Exactly three: the reconcile job's TTL purge of a session that never
    // completed, the administrator's purge of ONE soft-deleted object, and the
    // retention purge of soft-deleted, unreferenced rows (Issue #1819).
    expect(deletes.length).toBe(3);

    const ttl = deletes.find((sql) => sql.includes("status = 'failed'"))!;
    const retention = deletes.find((sql) => sql.includes("plan.cutoff"))!;
    const purge = deletes.find((sql) => sql !== ttl && sql !== retention)!;

    expect(ttl).toBeDefined();
    expect(ttl).toContain("AND id =");
    expect(ttl).toContain("created_at <");
    expect(purge).toBeDefined();
    expect(purge).toContain("AND id =");
    expect(purge).toContain("deleted_at IS NOT NULL");
    expect(purge).not.toMatch(/created_at|now\(\)|interval/i);
    // Age is only ever applied to rows that were soft-deleted AND are unreferenced.
    expect(retention).toContain("deleted_at IS NOT NULL");
    expect(retention).toContain("awcms_media_object_has_column_reference");
    expect(retention).toContain("ANY(");
    expect(retention).not.toContain("status = 'failed'");
  });
});
