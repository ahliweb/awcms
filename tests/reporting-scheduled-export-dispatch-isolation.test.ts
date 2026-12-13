/**
 * Issue #1970 — one tenant's failure must not stop the scheduled export run
 * for the tenants after it. Drives `dispatchDueScheduledExports` against a fake
 * `Bun.SQL` (the failure under test is thrown by the database layer, and the
 * isolation is a property of the loop, not of Postgres).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import { resetWorkClassGatesForTests } from "../src/lib/database/work-class";
import { dispatchDueScheduledExports } from "../src/modules/reporting/application/scheduled-export-dispatch";
import { listRegisteredProjectionDescriptors } from "../src/modules/reporting/application/projection-directory";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const T3 = "33333333-3333-3333-3333-333333333333";

type Fault = "list" | "record" | null;

function projectionKey(): string {
  const descriptor = listRegisteredProjectionDescriptors().find(
    (candidate) => candidate.scope === "tenant"
  );

  expect(descriptor).toBeDefined();

  return descriptor!.key;
}

function fakeSql(faults: Record<string, Fault>) {
  const recorded: string[] = [];
  const key = projectionKey();
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ? ");
    const tenantId = values.find(
      (value): value is string => typeof value === "string" && value in faults
    );

    if (text.includes("FROM awcms_tenants")) {
      return Promise.resolve([{ id: T1 }, { id: T2 }, { id: T3 }]);
    }

    if (text.includes("FROM awcms_reporting_scheduled_exports")) {
      if (faults[tenantId!] === "list") {
        return Promise.reject(
          new Error("connection lost for owner@example.test")
        );
      }

      return Promise.resolve([
        {
          id: `cfg-${tenantId}`,
          projection_key: key,
          format: "csv",
          schedule_interval_minutes: 60,
          enabled: true,
          filter: null,
          created_by: null,
          created_at: new Date(),
          updated_at: new Date()
        }
      ]);
    }

    if (text.includes("INSERT INTO awcms_reporting_export_runs")) {
      if (faults[tenantId!] === "record") {
        return Promise.reject(new Error("database busy"));
      }

      recorded.push(tenantId!);

      return Promise.resolve([
        {
          id: "run",
          projection_key: key,
          format: "csv",
          status: values[4],
          row_count: 0,
          created_at: new Date(),
          completed_at: new Date()
        }
      ]);
    }

    return Promise.resolve([]);
  };

  run.unsafe = () => Promise.resolve([]);
  run.begin = (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
    callback(run as unknown as Bun.TransactionSQL);

  return { sql: run as unknown as Bun.SQL, recorded };
}

describe("scheduled export dispatch isolates a failing tenant (Issue #1970)", () => {
  let root: string;
  const previousRoot = process.env.REPORTING_EXPORT_ROOT_PATH;

  beforeEach(async () => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
    root = await mkdtemp(join(tmpdir(), "awcms-export-isolation-"));
    process.env.REPORTING_EXPORT_ROOT_PATH = root;
  });

  afterEach(async () => {
    if (previousRoot === undefined) {
      delete process.env.REPORTING_EXPORT_ROOT_PATH;
    } else {
      process.env.REPORTING_EXPORT_ROOT_PATH = previousRoot;
    }

    await rm(root, { recursive: true, force: true });
  });

  test("with no fault every tenant is exported and the run is a success", async () => {
    const { sql, recorded } = fakeSql({ [T1]: null, [T2]: null, [T3]: null });

    const result = await dispatchDueScheduledExports(sql);

    expect(result.status).toBe("success");
    expect(recorded).toEqual([T1, T2, T3]);
    expect(result).toMatchObject({ tenantsFailed: 0, exportsFailed: 0 });
  });

  test("tenant 2 of 3 fails the due lookup: tenants 1 and 3 are still exported and the run is `partial`", async () => {
    const { sql, recorded } = fakeSql({ [T1]: null, [T2]: "list", [T3]: null });

    const result = await dispatchDueScheduledExports(sql);

    expect(recorded).toEqual([T1, T3]);
    expect(result.status).toBe("partial");
    expect(result).toMatchObject({
      tenantsChecked: 3,
      tenantsFailed: 1,
      exportsAttempted: 2
    });
    // The error class only: the message carried an e-mail address.
    expect(result.failures).toEqual([{ tenantId: T2, errorClass: "Error" }]);
    expect(JSON.stringify(result)).not.toContain("owner@example.test");
  });

  test("tenant 2 of 3 throws while recording the export run: tenants 1 and 3 are still exported and the run is `partial`", async () => {
    const { sql, recorded } = fakeSql({
      [T1]: null,
      [T2]: "record",
      [T3]: null
    });

    const result = await dispatchDueScheduledExports(sql);

    expect(recorded).toEqual([T1, T3]);
    expect(result.status).toBe("partial");
    expect(result).toMatchObject({
      tenantsFailed: 1,
      exportsAttempted: 3,
      exportsFailed: 1
    });
    expect(JSON.stringify(result)).not.toContain("database busy");
  });
});
