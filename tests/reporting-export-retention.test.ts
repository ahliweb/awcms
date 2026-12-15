/**
 * Retention of expired export runs and their artifact files (Issue #1969,
 * finding B-PERF-04): a run is deleted, file first and row second, once its
 * `expires_at` is more than one day past.
 *
 * Pure: a fake `sql` that records the order of statements and file removals,
 * temp directories for the file removal, the registry, source text and `sql/`.
 * The behaviour as the real `awcms_worker` role is in
 * `tests/integration/reporting-export-retention.integration.test.ts`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import type { LegalHoldGuardPort } from "../src/modules/_shared/ports/legal-hold-guard-port";
import {
  EXPORT_RETENTION_GRACE_DAYS,
  EXPORT_RETENTION_PURGE_BATCH_LIMIT,
  previewExpiredExportRuns,
  purgeExpiredExportRuns,
  type ExportArtifactRemover
} from "../src/modules/reporting/application/export-retention-purge";
import {
  ExportArtifactPathError,
  removeLocalExportArtifact
} from "../src/modules/reporting/infrastructure/local-export-adapter";
import {
  REPORTING_EXPORT_RUNS_LIFECYCLE_KEY,
  reportingModule
} from "../src/modules/reporting/module";
import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";
import {
  REPORTING_EXPORT_RETENTION_FLOOR_POLICIES,
  RETIRED_TENANT_TABLE_PRIVILEGES,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";

const MIGRATION = readFileSync(
  "sql/191_awcms_reporting_export_retention.sql",
  "utf8"
);
const PURGE = readFileSync(
  "src/modules/reporting/application/export-retention-purge.ts",
  "utf8"
);
const TENANT = "11111111-1111-4111-8111-111111111111";

/** SQL / source with its comments blanked, so prose naming a statement is not mistaken for one. */
function code(text: string): string {
  return text
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("the migration", () => {
  const sql = code(MIGRATION);

  test("grants the worker DELETE and nothing else", () => {
    expect(sql).toContain(
      "GRANT DELETE ON awcms_reporting_export_runs TO awcms_worker;"
    );
    expect(sql).not.toMatch(/GRANT\s+(INSERT|UPDATE|ALL|SELECT)/i);
    expect(sql).not.toMatch(/\bTO\s+awcms_app\b/);
  });

  test("the floor is RESTRICTIVE, FOR DELETE, TO awcms_worker, one day after expires_at", () => {
    const policy = sql.match(
      /CREATE POLICY awcms_reporting_export_runs_worker_retention_floor[\s\S]*?;/
    )![0];

    expect(policy).toContain("AS RESTRICTIVE");
    expect(policy).toContain("FOR DELETE");
    expect(policy).toContain("TO awcms_worker");
    expect(policy).toContain("USING (expires_at < now() - interval '1 day')");
  });

  test("does not turn RLS off or weaken it", () => {
    expect(sql).not.toMatch(
      /DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE|BYPASSRLS/i
    );
    expect(sql).not.toMatch(/DROP\s+POLICY[^;]*tenant_isolation/i);
  });
});

describe("one window, written everywhere it is enforced", () => {
  const descriptor = reportingModule.dataLifecycle!.find(
    (d) => d.key === REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
  )!;

  test("the constant, the descriptor and the readiness pin all say one day", () => {
    expect(EXPORT_RETENTION_GRACE_DAYS).toBe(1);
    expect(descriptor.retentionMinDays).toBe(EXPORT_RETENTION_GRACE_DAYS);
    expect(descriptor.defaultRetentionDays).toBe(EXPORT_RETENTION_GRACE_DAYS);
    expect(descriptor.retentionMaxDays).toBe(EXPORT_RETENTION_GRACE_DAYS);
    expect(REPORTING_EXPORT_RETENTION_FLOOR_POLICIES).toHaveLength(1);
    expect(REPORTING_EXPORT_RETENTION_FLOOR_POLICIES[0]!.expression).toBe(
      "(expires_at < (now() - '1 day'::interval))"
    );
    expect(REPORTING_EXPORT_RETENTION_FLOOR_POLICIES[0]!.command).toBe("d");
  });

  test("the SELECT, the DELETE and the dry-run count carry the same predicate on the same column", () => {
    const body = code(PURGE);
    const predicate =
      /expires_at < now\(\) - make_interval\(days => \$\{EXPORT_RETENTION_GRACE_DAYS\}\)/g;

    expect(body.match(predicate)).toHaveLength(3);
    // The DELETE re-asserts it: it is not enough that the SELECT did.
    expect(body).toMatch(
      /DELETE FROM awcms_reporting_export_runs[\s\S]*?expires_at < now\(\) - make_interval/
    );
  });

  test("ages are measured on the database clock, never a JS Date", () => {
    const body = code(PURGE);

    expect(body).not.toMatch(/new Date\(|Date\.now\(|performance\.now\(/);
  });

  test("the batch limit never exceeds the descriptor's", () => {
    expect(EXPORT_RETENTION_PURGE_BATCH_LIMIT).toBeLessThanOrEqual(
      descriptor.batchLimit
    );
  });
});

describe("the descriptor, the job and the ledger agree", () => {
  const descriptor = reportingModule.dataLifecycle!.find(
    (d) => d.key === REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
  )!;

  test("is delegated to the purge job, honours a legal hold, and is keyed on expires_at", () => {
    expect(descriptor.tableName).toBe("awcms_reporting_export_runs");
    expect(descriptor.executionMode).toBe("delegated");
    expect(descriptor.cursorColumn).toBe("expires_at");
    expect(descriptor.legalHold).toEqual({
      applicable: true,
      precedence: "overrides_retention"
    });
    expect(descriptor.existingAdopter?.jobCommand).toBe(
      "bun run reporting:exports:purge"
    );
    expect(descriptor.existingAdopter?.purgeFunctionRef).toBe(
      "src/modules/reporting/application/export-retention-purge.ts#purgeExpiredExportRuns"
    );
  });

  test("the job is declared by the module and wired in package.json", () => {
    expect(reportingModule.jobs?.map((j) => j.command)).toContain(
      "bun run reporting:exports:purge"
    );
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;

    expect(scripts["reporting:exports:purge"]).toBe(
      "bun scripts/reporting-exports-purge.ts"
    );
  });

  test("the table left the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(
      "awcms_reporting_export_runs"
    );
  });

  test("the worker gained DELETE on the table and still has no UPDATE", () => {
    const grants = WORKER_ROLE_GRANTS["awcms_reporting_export_runs"]!;

    expect([...grants].sort()).toEqual(["DELETE", "INSERT", "SELECT"]);
  });
});

describe("removeLocalExportArtifact", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "awcms-export-purge-"));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function seed(tenant: string, name: string): string {
    const dir = join(root, tenant, "reporting", "access_audit_summary");

    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);

    writeFileSync(file, "metricKey,label,value\n");

    return file;
  }

  test("deletes the file and leaves the directory", async () => {
    const file = seed(TENANT, "a.csv");

    expect(await removeLocalExportArtifact(root, TENANT, file)).toBe("removed");
    expect(existsSync(file)).toBe(false);
    expect(
      existsSync(join(root, TENANT, "reporting", "access_audit_summary"))
    ).toBe(true);
  });

  test("a file that is already gone is a success, so a retry can finish the row", async () => {
    const file = seed(TENANT, "gone.csv");

    rmSync(file);
    expect(await removeLocalExportArtifact(root, TENANT, file)).toBe(
      "already_gone"
    );
  });

  test("refuses a path outside the tenant's directory and touches nothing", async () => {
    const other = seed("22222222-2222-4222-8222-222222222222", "other.csv");
    const sibling = seed(`${TENANT}-evil`, "sibling.csv");
    const traversal = join(
      root,
      TENANT,
      "..",
      "22222222-2222-4222-8222-222222222222",
      "reporting",
      "access_audit_summary",
      "other.csv"
    );

    for (const path of [
      other,
      sibling,
      traversal,
      "/etc/passwd",
      join(root, TENANT)
    ]) {
      await expect(
        removeLocalExportArtifact(root, TENANT, path)
      ).rejects.toBeInstanceOf(ExportArtifactPathError);
    }
    expect(existsSync(other)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
  });

  test("never removes a directory", async () => {
    const dir = join(
      root,
      TENANT,
      "reporting",
      "access_audit_summary",
      "subdir"
    );

    mkdirSync(dir, { recursive: true });
    await expect(
      removeLocalExportArtifact(root, TENANT, dir)
    ).rejects.toThrow();
    expect(existsSync(dir)).toBe(true);
  });
});

/**
 * A fake `sql` that answers the three statements the purge issues and records
 * the order of everything, files included.
 */
function harness(due: { id: string; storage_path: string | null }[]) {
  const events: string[] = [];
  const state = { deleteThrows: false, deleted: [] as string[], begins: 0 };

  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");

    if (/DELETE FROM awcms_reporting_export_runs/.test(text)) {
      events.push("delete");
      if (state.deleteThrows) throw new Error("connection lost");
      const ids = values.find((v) => Array.isArray(v)) as string[];

      state.deleted = ids;

      return Promise.resolve(ids.map((id) => ({ id })));
    }
    if (/SELECT id, storage_path/.test(text)) {
      events.push("select");

      return Promise.resolve(due);
    }
    if (/count\(\*\)/.test(text)) {
      events.push("count");

      return Promise.resolve([{ total: due.length }]);
    }
    events.push("audit");

    return Promise.resolve([]);
  }) as unknown as Bun.TransactionSQL;

  (tx as unknown as { unsafe: unknown }).unsafe = async () => [];
  (tx as unknown as { array: unknown }).array = (values: unknown[]) => values;

  const sql = {
    begin: async (callback: (t: Bun.TransactionSQL) => Promise<unknown>) => {
      state.begins += 1;

      return callback(tx);
    }
  } as unknown as Bun.SQL;

  return { sql, events, state };
}

const notHeld: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

describe("purgeExpiredExportRuns", () => {
  beforeEach(() => resetDatabaseCircuitBreakerForTests());

  const rows = [
    { id: "a", storage_path: "/x/a.csv" },
    { id: "b", storage_path: "/x/b.json" },
    { id: "c", storage_path: null }
  ];

  test("deletes every file BEFORE the row that points at it", async () => {
    const { sql, events, state } = harness(rows);
    const removeArtifact: ExportArtifactRemover = async (_t, path) => {
      events.push(`remove:${path}`);

      return "removed";
    };

    const result = await purgeExpiredExportRuns(sql, TENANT, notHeld, {
      rootPath: "/x",
      removeArtifact
    });

    expect(events.slice(0, 4)).toEqual([
      "select",
      "remove:/x/a.csv",
      "remove:/x/b.json",
      "delete"
    ]);
    expect(state.deleted).toEqual(["a", "b", "c"]);
    expect(result).toEqual({
      purgedRows: 3,
      artifactsRemoved: 2,
      artifactFailures: 0,
      skippedForLegalHold: false
    });
  });

  test("a run whose file cannot be removed keeps its row; the others go", async () => {
    const { sql, state } = harness(rows);
    const removeArtifact: ExportArtifactRemover = async (_t, path) => {
      if (path === "/x/a.csv") throw new ExportArtifactPathError();

      return "removed";
    };

    const result = await purgeExpiredExportRuns(sql, TENANT, notHeld, {
      rootPath: "/x",
      removeArtifact
    });

    expect(state.deleted).toEqual(["b", "c"]);
    expect(result.purgedRows).toBe(2);
    expect(result.artifactFailures).toBe(1);
  });

  test("when no file can be removed, no row is deleted at all", async () => {
    const { sql, events } = harness([{ id: "a", storage_path: "/x/a.csv" }]);

    const result = await purgeExpiredExportRuns(sql, TENANT, notHeld, {
      rootPath: "/x",
      removeArtifact: async () => {
        throw new Error("EACCES");
      }
    });

    expect(events).not.toContain("delete");
    expect(result).toEqual({
      purgedRows: 0,
      artifactsRemoved: 0,
      artifactFailures: 1,
      skippedForLegalHold: false
    });
  });

  test("a crash after the files and before the row is finished by the next pass", async () => {
    const first = harness(rows);

    first.state.deleteThrows = true;
    await expect(
      purgeExpiredExportRuns(first.sql, TENANT, notHeld, {
        rootPath: "/x",
        removeArtifact: async () => "removed"
      })
    ).rejects.toThrow("connection lost");

    // The rows survived with their files gone: the retry finds them missing,
    // which is a success, and deletes the rows.
    const second = harness(rows);
    const result = await purgeExpiredExportRuns(second.sql, TENANT, notHeld, {
      rootPath: "/x",
      removeArtifact: async () => "already_gone"
    });

    expect(second.state.deleted).toEqual(["a", "b", "c"]);
    expect(result.purgedRows).toBe(3);
    expect(result.artifactsRemoved).toBe(0);
  });

  test("a legal hold stops the tenant before anything is read, removed or deleted", async () => {
    const { sql, events } = harness(rows);
    let removed = 0;

    const result = await purgeExpiredExportRuns(
      sql,
      TENANT,
      { isDescriptorHeld: async () => true },
      {
        rootPath: "/x",
        removeArtifact: async () => {
          removed += 1;

          return "removed";
        }
      }
    );

    expect(result).toEqual({
      purgedRows: 0,
      artifactsRemoved: 0,
      artifactFailures: 0,
      skippedForLegalHold: true
    });
    expect(removed).toBe(0);
    expect(events).toEqual([]);
  });

  test("a whole pass is ONE transaction: hold check, select, files, delete (Issue #1938)", async () => {
    const { sql, events, state } = harness(rows);
    const asked: string[] = [];

    const result = await purgeExpiredExportRuns(
      sql,
      TENANT,
      {
        isDescriptorHeld: async (_tx, _tenant, key) => {
          asked.push(key);
          events.push("hold-check");

          return false;
        }
      },
      {
        rootPath: "/x",
        removeArtifact: async (_t, path) => {
          events.push(`remove:${path}`);

          return "removed";
        }
      }
    );

    // The shared retention lock the guard takes lives only as long as the
    // transaction, so the check and the irreversible file removal must share it.
    expect(state.begins).toBe(1);
    expect(asked).toEqual([REPORTING_EXPORT_RUNS_LIFECYCLE_KEY]);
    expect(events.slice(0, 5)).toEqual([
      "hold-check",
      "select",
      "remove:/x/a.csv",
      "remove:/x/b.json",
      "delete"
    ]);
    expect(result.purgedRows).toBe(3);
  });

  test("a file already gone (ENOENT) is a success: the next pass finishes a rolled-back batch", async () => {
    const { sql, state } = harness(rows);

    await purgeExpiredExportRuns(sql, TENANT, notHeld, {
      rootPath: "/x",
      removeArtifact: async () => "already_gone"
    });

    expect(state.deleted).toEqual(["a", "b", "c"]);
  });

  test("the dry run counts, asks the same hold question, and changes nothing", async () => {
    const { sql, events } = harness(rows);

    expect(await previewExpiredExportRuns(sql, TENANT, notHeld)).toEqual({
      dueRows: 3,
      skippedForLegalHold: false
    });
    expect(
      await previewExpiredExportRuns(sql, TENANT, {
        isDescriptorHeld: async () => true
      })
    ).toEqual({
      dueRows: 0,
      skippedForLegalHold: true
    });
    expect(events).toEqual(["count"]);
  });
});

describe("sql/948: the runtime role loses DELETE on the export runs (Issue #2109)", () => {
  test("the migration revokes only DELETE from awcms_app on this table", () => {
    const text = readFileSync(
      "sql/948_awcms_reporting_export_runs_app_no_delete.sql",
      "utf8"
    );
    const code = text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(code).toContain(
      "REVOKE DELETE ON awcms_reporting_export_runs FROM awcms_app;"
    );
    expect(code).not.toMatch(/REVOKE\s+(ALL|SELECT|INSERT|UPDATE)/i);
  });

  test("the readiness matrix pins SELECT, INSERT, UPDATE and no DELETE for awcms_app", () => {
    expect(RETIRED_TENANT_TABLE_PRIVILEGES.awcms_reporting_export_runs).toEqual(
      ["SELECT", "INSERT", "UPDATE"]
    );
  });

  test("the only DELETE writer in src/ and scripts/ is the retention purge", () => {
    const writers: string[] = [];

    for (const root of ["src", "scripts"]) {
      for (const file of new Bun.Glob("**/*.ts").scanSync(root)) {
        const text = readFileSync(join(root, file), "utf8");

        if (/DELETE\s+FROM\s+awcms_reporting_export_runs/i.test(text)) {
          writers.push(join(root, file));
        }
      }
    }

    expect(writers).toEqual([
      "src/modules/reporting/application/export-retention-purge.ts"
    ]);
  });
});
