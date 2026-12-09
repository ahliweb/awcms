/**
 * Issue #1687 (epic #1397, owner decision of 7 Dec 2026): the tenant
 * authentication policy (`awcms_tenant_auth_policies`) is BOUNDED BY DESIGN,
 * one row per tenant, and is answered by a reasoned refusal in
 * `identity_access`, never by an age-based purge.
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
import { listModules } from "../src/modules";

const TABLE = "awcms_tenant_auth_policies";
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

describe("tenant auth policy: bounded by design, one row per tenant", () => {
  test("identity_access declares the reasoned refusal with its ceiling and basis", () => {
    const module = listModules().find((m) => m.key === "identity_access")!;
    const entry = module.exemptions?.boundedByDesign?.find(
      (candidate) => candidate.table === TABLE
    );

    expect(entry).toBeDefined();
    expect(entry!.reason).toContain("ONE row per tenant");
    expect(entry!.reason).toContain("break_glass_identity_ids");
    expect(entry!.reason).toContain("No code deletes the row");
    expect(collectBoundedByDesign(collectTables()).problems).toEqual([]);
  });

  test("it is not in the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(TABLE);
  });

  test("no code deletes a policy row (the refusal says none does)", () => {
    const offenders = sources(join(ROOT, "src")).filter((file) =>
      new RegExp(`DELETE\\s+FROM\\s+${TABLE}`, "i").test(
        readFileSync(file, "utf8")
      )
    );

    expect(offenders).toEqual([]);
  });
});
