/**
 * Issue #1696 (epic #1397, owner decision of 6 Dec 2026, class "Bukti tata
 * kelola"): the legal-hold register is governance evidence, retained with no
 * age-based purge, and is answered by a reasoned refusal in `data_lifecycle`.
 *
 * Pure: reads the module registry and the sources.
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

const TABLE = "awcms_data_lifecycle_legal_holds";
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

describe("legal holds: evidence with no age-based purge", () => {
  test("data_lifecycle declares the reasoned refusal, and no age-based descriptor exists", () => {
    const module = listModules().find((m) => m.key === "data_lifecycle")!;
    const entry = module.exemptions?.boundedByDesign?.find(
      (candidate) => candidate.table === TABLE
    );

    expect(entry).toBeDefined();
    expect(entry!.reason).toContain("NO age-based purge");
    expect(entry!.reason).toContain("no code deletes a row");
    expect(entry!.reason).toContain("`unknown`");
    expect(collectBoundedByDesign(collectTables()).problems).toEqual([]);
    // An age-based descriptor would delete a still-active hold.
    expect(collectDescribedTables()).not.toContain(TABLE);
    expect(
      module.dataLifecycle?.some((d) => d.tableName === TABLE) ?? false
    ).toBe(false);
  });

  test("it is not in the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
  });

  test("the service ends a hold by UPDATE (released), and nothing deletes one", () => {
    const service = readFileSync(
      join(
        ROOT,
        "src/modules/data-lifecycle/application/legal-hold-service.ts"
      ),
      "utf8"
    );

    expect(service).toContain("SET status = 'released'");

    const offenders = sources(join(ROOT, "src")).filter((file) =>
      new RegExp(`DELETE\\s+FROM\\s+${TABLE}\\b`, "i").test(
        readFileSync(file, "utf8")
      )
    );

    expect(offenders).toEqual([]);
  });
});
