/**
 * Issue #1504 / ADR-0172 Decision 3.3 — the capacity model counts PROCESSES per
 * instance (`APP_PROCESS_COUNT`), not only replicas. Pure: every case passes
 * its own `env`.
 */
import { describe, expect, test } from "bun:test";

import {
  computeCapacityUsage,
  evaluateCapacityBudget,
  loadCapacityConfigFromEnv
} from "../src/lib/database/capacity-config";
import { formatCapacityReport } from "../src/lib/database/capacity-report";

const appTotal = (env: Record<string, string>, scenario: "expected" | "max") =>
  computeCapacityUsage(loadCapacityConfigFromEnv(env), scenario).perClass.find(
    (c) => c.processClass === "app"
  )!.connections;

describe("app connections = instances x processes x pool_max", () => {
  test("with N = 2 the node-wide app total is twice the N = 1 total", () => {
    const n1 = appTotal({ APP_PROCESS_COUNT: "1" }, "max");
    const n2 = appTotal({ APP_PROCESS_COUNT: "2" }, "max");

    expect(n1).toBe(20);
    expect(n2).toBe(40);
    expect(n2).toBe(2 * n1);
  });

  test("unset APP_PROCESS_COUNT is 1, identical to the pre-#1504 model", () => {
    expect(appTotal({}, "max")).toBe(
      appTotal({ APP_PROCESS_COUNT: "1" }, "max")
    );
    expect(evaluateCapacityBudget(loadCapacityConfigFromEnv({})).ok).toBe(true);
  });

  test("replicas and processes multiply", () => {
    expect(
      appTotal(
        {
          APP_PROCESS_COUNT: "2",
          DATABASE_CAPACITY_APP_INSTANCES_MIN: "2",
          DATABASE_CAPACITY_APP_INSTANCES_EXPECTED: "2",
          DATABASE_CAPACITY_APP_INSTANCES_MAX: "3",
          DATABASE_POOL_MAX: "10"
        },
        "max"
      )
    ).toBe(3 * 2 * 10);
  });

  test("only the app class is multiplied; worker and setup are separate processes", () => {
    const usage = computeCapacityUsage(
      loadCapacityConfigFromEnv({ APP_PROCESS_COUNT: "4" }),
      "max"
    );

    expect(
      usage.perClass.map((c) => [c.processClass, c.processesPerInstance])
    ).toEqual([
      ["app", 4],
      ["worker", 1],
      ["setup", 1]
    ]);
  });

  test("the process count is not capped by THIS machine's vCPUs (the check runs elsewhere)", () => {
    expect(appTotal({ APP_PROCESS_COUNT: "512" }, "max")).toBe(512 * 20);
  });
});

describe("a product above the budget fails the check", () => {
  test("direct PostgreSQL: N = 3 x pool 20 + worker 20 + setup 20 = 100 > 95 available", () => {
    const base = { DATABASE_CAPACITY_APPROVED_CONNECTIONS: "100" };
    const ok = evaluateCapacityBudget(
      loadCapacityConfigFromEnv({ ...base, APP_PROCESS_COUNT: "2" })
    );
    const bad = evaluateCapacityBudget(
      loadCapacityConfigFromEnv({ ...base, APP_PROCESS_COUNT: "3" })
    );

    expect(ok.worstCase.totalConnections).toBe(80);
    expect(ok.ok).toBe(true);
    expect(bad.worstCase.totalConnections).toBe(100);
    expect(bad.exceedsAtMax).toBe(true);
    expect(bad.ok).toBe(false);
  });

  test("PgBouncer: the app-side total must fit max_client_conn", () => {
    const env = {
      DATABASE_PGBOUNCER: "true",
      DATABASE_CAPACITY_PGBOUNCER_MAX_CLIENT_CONN: "80",
      DATABASE_CAPACITY_PGBOUNCER_DEFAULT_POOL_SIZE: "10",
      DATABASE_CAPACITY_APPROVED_CONNECTIONS: "100"
    };
    const fits = evaluateCapacityBudget(
      loadCapacityConfigFromEnv({ ...env, APP_PROCESS_COUNT: "2" })
    );
    const over = evaluateCapacityBudget(
      loadCapacityConfigFromEnv({ ...env, APP_PROCESS_COUNT: "3" })
    );

    expect(fits.ok).toBe(true);
    expect(over.ok).toBe(false);
  });
});

describe("a malformed APP_PROCESS_COUNT fails closed", () => {
  test("is a failing finding, never silently read as 1", () => {
    for (const bad of ["0", "-1", "2.5", "two", "1e1", "2 3", "5000"]) {
      const report = evaluateCapacityBudget(
        loadCapacityConfigFromEnv({ APP_PROCESS_COUNT: bad })
      );

      expect(report.ok, bad).toBe(false);
      expect(
        report.findings.some((f) => f.code === "app_process_count_invalid"),
        bad
      ).toBe(true);
    }
  });
});

describe("the report states the formula inputs", () => {
  test("prints instances x processes x pool per class and the formula legend", () => {
    const report = evaluateCapacityBudget(
      loadCapacityConfigFromEnv({ APP_PROCESS_COUNT: "2" })
    );
    const text = formatCapacityReport(report).join("\n");

    expect(text).toContain("instances x processes x pool_max");
    expect(text).toContain("app 1x2x20=40");
    expect(text).toContain("worker 1x1x20=20");
  });
});
