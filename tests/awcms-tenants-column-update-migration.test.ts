/**
 * Pure (no database) pin for `sql/1001_awcms_tenants_app_column_update.sql`
 * (Issue #1996): the migration text and the central matrix
 * `GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS` must agree, and the matrix must cover
 * every column the two real `UPDATE awcms_tenants` writers touch. The real
 * grants are proved against PostgreSQL in
 * `tests/integration/awcms-tenants-column-update.integration.test.ts` and in
 * `security-readiness-failclosed.test.ts` (state d4).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS,
  GLOBAL_TABLE_FORBIDDEN_PRIVILEGES,
  centralPrivilegeOwners,
  defaultRuntimeRoleGrantsPolicy
} from "../scripts/security-readiness";

const ROOT = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

/** Statements only: comment lines dropped, so prose cannot satisfy a pin. */
function statements(path: string): string {
  return read(path)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

const MIGRATION = "sql/1001_awcms_tenants_app_column_update.sql";
/** Later migrations that grant one more named column (Issue #1698). */
const LATER_GRANTS = ["sql/1171_awcms_tenant_service_end.sql"];

/** Columns `UPDATE awcms_tenants SET ...` assigns in a source file. */
function assignedColumns(source: string): string[] {
  const columns = new Set<string>();

  for (const match of source.matchAll(
    /UPDATE\s+awcms_tenants\s+SET([\s\S]*?)\bWHERE\b/g
  )) {
    for (const assignment of match[1]!.matchAll(/(?:^|,)\s*(\w+)\s*=/g)) {
      columns.add(assignment[1]!);
    }
  }

  return [...columns].sort();
}

describe("sql/1001 awcms_tenants column-level UPDATE (Issue #1996)", () => {
  const text = statements(MIGRATION);
  const granted = [text, ...LATER_GRANTS.map(statements)]
    .flatMap((sql) =>
      (
        sql.match(
          /GRANT UPDATE \(([^)]*)\) ON awcms_tenants TO awcms_app;/
        )?.[1] ?? ""
      ).split(",")
    )
    .map((column) => column.trim())
    .filter(Boolean)
    .sort();

  test("revokes the table-wide UPDATE and grants column-level UPDATE to awcms_app", () => {
    expect(text).toMatch(/REVOKE UPDATE ON awcms_tenants FROM awcms_app;/);
    expect(text).toMatch(
      /GRANT UPDATE \([^)]+\) ON awcms_tenants TO awcms_app;/
    );
    // The revoke comes first, otherwise the column grant is moot.
    expect(text.indexOf("REVOKE UPDATE")).toBeLessThan(
      text.indexOf("GRANT UPDATE (")
    );
  });

  test("touches only UPDATE: no INSERT/DELETE/RLS statement, no table-wide GRANT", () => {
    expect(text).not.toMatch(/GRANT UPDATE ON/);
    expect(text).not.toMatch(/REVOKE (INSERT|DELETE|SELECT|ALL)/i);
    expect(text).not.toMatch(/ROW LEVEL SECURITY|CREATE POLICY|DROP POLICY/i);
    expect(text).not.toMatch(/\bBEGIN\b|\bCOMMIT\b/);
  });

  test("the granted columns equal the central matrix exactly", () => {
    expect(granted).toEqual(
      [...GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS.awcms_tenants!].sort()
    );
  });

  test("the grant never includes identity, creation or future columns", () => {
    for (const column of ["id", "tenant_code", "created_at", "created_by"]) {
      expect(granted).not.toContain(column);
    }
  });

  test("covers every column the real UPDATE awcms_tenants writers assign", () => {
    const written = [
      ...assignedColumns(
        read(
          "src/modules/tenant-admin/application/tenant-settings-directory.ts"
        )
      ),
      ...assignedColumns(
        read("src/modules/tenant-admin/application/tenant-lifecycle.ts")
      )
    ];

    expect(written.length).toBeGreaterThan(0);
    for (const column of written) {
      expect(granted).toContain(column);
    }
    // And nothing is granted that no writer assigns (least privilege).
    expect([...new Set(written)].sort()).toEqual(granted);
  });

  test("no other source file UPDATEs awcms_tenants (a new writer must be added here on purpose)", () => {
    const known = new Set([
      "src/modules/tenant-admin/application/tenant-settings-directory.ts",
      "src/modules/tenant-admin/application/tenant-lifecycle.ts"
    ]);
    const found: string[] = [];
    const glob = new Bun.Glob("{src,scripts}/**/*.ts");

    for (const file of glob.scanSync({ cwd: ROOT })) {
      if (
        /UPDATE\s+awcms_tenants\b/i.test(read(file)) &&
        !known.has(file) &&
        // Readiness probes assert the grant itself, they are not writers.
        !file.startsWith("scripts/")
      ) {
        found.push(file);
      }
    }

    expect(found).toEqual([]);
  });

  test("the matrix is a central privilege owner and the default policy carries it", () => {
    expect(centralPrivilegeOwners().has("awcms_tenants")).toBe(true);
    expect(defaultRuntimeRoleGrantsPolicy().columnUpdateGrants).toEqual(
      GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS
    );
    // DELETE stays forbidden at table level (sql/021) and is not listed twice.
    expect(GLOBAL_TABLE_FORBIDDEN_PRIVILEGES.awcms_tenants).toEqual(["DELETE"]);
  });
});
