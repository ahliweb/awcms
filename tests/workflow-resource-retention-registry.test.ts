/**
 * Issue #1818 / ADR-0185 section 6: a module that starts an approval for a
 * governed resource must STATE how long the evidence is kept. This test finds
 * every `startWorkflowInstance(` call in `src/` and demands that its
 * `resourceType` has a row in `awcms_workflow_resource_retention` (seeded by a
 * migration; no application role can write the table).
 *
 * A type with no row would silently get the 1,825-day default, which is what
 * "everything else" means; the point is that a regulated resource cannot be
 * added without someone writing its floor down. The mutation proofs are in this
 * file: the checker is run over synthetic sources and migrations.
 *
 * Pure: reads `src/` and `sql/` only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { loadMigrations } from "../scripts/lib/migrations";
import {
  checkResourceRegistry,
  findStartedResourceTypes,
  registeredResourceTypes,
  type SourceFile
} from "../scripts/lib/workflow-retention-catalogue";

const ROOT = join(import.meta.dir, "..");

function sourceFiles(): SourceFile[] {
  const out: SourceFile[] = [];

  for (const relative of readdirSync(join(ROOT, "src"), { recursive: true })) {
    const path = String(relative);

    if (
      !/\.(ts|tsx|astro)$/.test(path) ||
      /\.test\.|(^|\/)node_modules\//.test(path)
    ) {
      continue;
    }

    out.push({
      path: `src/${path}`,
      text: readFileSync(join(ROOT, "src", path), "utf8")
    });
  }

  return out;
}

const SQL = loadMigrations();
const SOURCES = sourceFiles();

describe("workflow resource retention registry (sql/756)", () => {
  test("the four seeded floors are what the scan reads", () => {
    expect([...registeredResourceTypes(SQL)].sort()).toEqual([
      "hr_attendance_correction",
      "omes_ai_egress_approval",
      "omes_operation_request",
      "procurement_document"
    ]);
  });

  test("the scan sees the five real start sites (it is not blind)", () => {
    const calls = findStartedResourceTypes(SOURCES);

    expect(calls.map((call) => call.value).sort()).toEqual([
      "hr_attendance_correction",
      "omes_ai_egress_approval",
      "omes_operation_request",
      "omes_operation_request",
      "procurement_document"
    ]);
  });

  test("every resourceType that starts an approval in src/ is registered, and none is unreadable", () => {
    const result = checkResourceRegistry(SOURCES, SQL);

    expect(result.noCalls).toBe(false);
    expect(result.unresolved).toEqual([]);
    expect(result.unregistered).toEqual([]);
  });

  test("a new module that starts an approval for an unregistered type is a finding", () => {
    const result = checkResourceRegistry(
      [
        ...SOURCES,
        {
          path: "src/modules/synthetic/application/start.ts",
          text: `await startWorkflowInstance(tx, {
                   tenantId,
                   workflowKey: "k",
                   resourceType: "payout_batch",
                   resourceId: id
                 });`
        }
      ],
      SQL
    );

    expect(result.unregistered).toEqual([
      "src/modules/synthetic/application/start.ts:1 (payout_batch)"
    ]);
  });

  test("a resourceType held in a constant is resolved; one the scan cannot read is a finding", () => {
    const resolved = checkResourceRegistry(
      [
        {
          path: "src/a.ts",
          text: `const KIND = "payout_batch";
                 startWorkflowInstance(tx, { resourceType: KIND });`
        }
      ],
      SQL
    );
    const unreadable = checkResourceRegistry(
      [
        {
          path: "src/b.ts",
          text: `startWorkflowInstance(tx, { resourceType: params.kind });`
        }
      ],
      SQL
    );

    expect(resolved.unregistered).toEqual(["src/a.ts:2 (payout_batch)"]);
    expect(unreadable.unresolved).toEqual(["src/b.ts:1 (params.kind)"]);
  });

  test("a call in a comment, and the definition itself, are not calls", () => {
    const result = checkResourceRegistry(
      [
        {
          path: "src/c.ts",
          text: `// startWorkflowInstance(tx, { resourceType: "ghost" })
                 export async function startWorkflowInstance(tx, params) {}`
        }
      ],
      SQL
    );

    expect(result.noCalls).toBe(true);
    expect(result.unregistered).toEqual([]);
  });

  test("a migration that registers the type makes the call pass", () => {
    const result = checkResourceRegistry(
      [
        {
          path: "src/d.ts",
          text: `startWorkflowInstance(tx, { resourceType: "payout_batch" });`
        }
      ],
      [
        ...SQL,
        {
          name: "999_awcms_synthetic_floor.sql",
          sql: `INSERT INTO awcms_workflow_resource_retention
                  (resource_type, min_retention_months, basis)
                VALUES ('payout_batch', 120, 'a reason');`
        }
      ]
    );

    expect(result.unregistered).toEqual([]);
  });
});
