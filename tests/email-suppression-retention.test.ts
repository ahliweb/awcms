/**
 * Issue #1689 (epic #1397, owner decision of 6 Dec 2026): `awcms_email_suppression_list`
 * has NO time limit (ADR-0179 answer 2) and is answered by a reasoned refusal
 * in the email module, never by an age-based purge.
 *
 * Pure: reads the module registry, `sql/` and the email module's sources.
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

const TABLE = "awcms_email_suppression_list";
const EMAIL_DIR = join(import.meta.dir, "..", "src", "modules", "email");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : []
  );
}

describe("email suppression list: no time limit, said out loud", () => {
  test("the table is answered by the email module's reasoned refusal", () => {
    const email = listModules().find((module) => module.key === "email")!;
    const entry = email.exemptions?.boundedByDesign?.find(
      (candidate) => candidate.table === TABLE
    );

    expect(entry).toBeDefined();
    // The basis is written down, not a number: the decision and its reason.
    expect(entry!.reason).toContain("ADR-0179");
    expect(entry!.reason).toContain("NOT bounded in time");

    const merged = collectBoundedByDesign(collectTables());

    expect(merged.problems).toEqual([]);
    expect(merged.entries.map((candidate) => candidate.table)).toContain(TABLE);
  });

  test("it has left the legacy ledger and has no age-based descriptor", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
    expect(collectDescribedTables()).not.toContain(TABLE);
  });

  test("no email code deletes from it by age or in bulk", () => {
    const deletes: string[] = [];

    for (const file of sources(EMAIL_DIR)) {
      const text = readFileSync(file, "utf8");

      for (const match of text.matchAll(
        /DELETE\s+FROM\s+awcms_email_suppression_list([\s\S]{0,200})/gi
      )) {
        deletes.push(match[1]!.split("RETURNING")[0]!);
      }
    }

    // Exactly one statement, the administrator lifting ONE entry by id.
    expect(deletes.length).toBe(1);
    expect(deletes[0]).toContain("tenant_id =");
    expect(deletes[0]).toContain("AND id =");
    expect(deletes[0]).not.toMatch(/created_at|now\(\)|interval/i);
  });

  test("no migration lets the worker role delete from it", () => {
    for (const migration of loadMigrations()) {
      const stripped = migration.sql.replace(/--.*$/gm, "");

      for (const grant of stripped.matchAll(
        /GRANT\s+([^;]*?)\s+ON\s+(?:TABLE\s+)?([^;]*?)\s+TO\s+([^;]*);/gis
      )) {
        const [, privileges, objects, roles] = grant;

        if (!new RegExp(`\\b${TABLE}\\b`).test(objects!)) continue;
        if (!/awcms_worker/.test(roles!)) continue;

        expect(privileges!).not.toMatch(/DELETE|UPDATE|ALL/i);
      }
    }
  });
});
