/**
 * Issue #1693 (epic #1397, owner decision of 7 Dec 2026): the 24-month policy
 * for three workflow tables is recorded as a reasoned refusal FOR NOW. It is a
 * recorded decision, not a purge: the purge path is Issue #1818 (ADR-0185).
 *
 * Pure: reads the module registry and the sources.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  collectBoundedByDesign,
  collectTables,
  TABLES_PREDATING_THE_RULE
} from "../scripts/data-lifecycle-table-coverage-check";

const TABLES = [
  "awcms_workflow_instances",
  "awcms_workflow_delegations",
  "awcms_workflow_task_assignments"
];
const ROOT = join(import.meta.dir, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entry.name === "node_modules"
        ? []
        : sources(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : []
  );
}

describe("workflow retention: recorded for now, nothing purged", () => {
  const entries = collectBoundedByDesign(collectTables()).entries;

  for (const table of TABLES) {
    test(`${table}: reasoned refusal that admits it is unbounded and unpurged`, () => {
      const entry = entries.find((candidate) => candidate.table === table);

      expect(entry).toBeDefined();
      expect(entry!.reason).toContain("NOT bounded");
      expect(entry!.reason).toContain("NOT automated");
      expect(entry!.reason).toContain("#1818");
      expect(entry!.reason).toContain("24 months");
      expect(TABLES_PREDATING_THE_RULE).not.toContain(table);
    });
  }

  test("the refusals pass the coverage gate's own validation", () => {
    expect(collectBoundedByDesign(collectTables()).problems).toEqual([]);
  });

  test("the other workflow tables stay on the ledger (no personal column, out of scope)", () => {
    for (const table of [
      "awcms_workflow_decisions",
      "awcms_workflow_definitions",
      "awcms_workflow_join_arrivals",
      "awcms_workflow_tasks"
    ]) {
      expect(TABLES_PREDATING_THE_RULE).toContain(table);
    }
  });

  test("no code deletes a row of the three tables (the reasons say none does)", () => {
    const files = [
      ...sources(join(ROOT, "src")),
      ...sources(join(ROOT, "scripts"))
    ];
    const offenders = files.filter((file) => {
      const text = readFileSync(file, "utf8");

      return TABLES.some((table) =>
        new RegExp(`DELETE\\s+FROM\\s+${table}\\b`, "i").test(text)
      );
    });

    // The workflow module's own purge, once it exists (Issue #1818), replaces
    // the refusals and this test together.
    expect(offenders).toEqual([]);
  });
});
