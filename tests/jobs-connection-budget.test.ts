import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  collectScheduledJobs,
  validateSchedules
} from "../scripts/jobs-crontab";
import {
  budgetProblems,
  expandCronField,
  expressionSlots,
  JOB_CONNECTION_BUDGET,
  slotLoads,
  worstCaseConnections,
  worstSlot
} from "../scripts/lib/jobs-connection-budget";
import {
  DEFAULT_JOB_POOL_MAX,
  parseJobPoolCap,
  resolvePoolMaxForKind
} from "../src/lib/database/client";
import { pendingMigrationsDetail } from "../src/modules/module-management/application/health-registry";
import { listModules } from "../src/modules";

function activeJobs() {
  const { jobs } = collectScheduledJobs(listModules());

  return jobs.flatMap((job) =>
    job.schedule.mode === "cron" &&
    job.schedule.backlog !== "review-before-first-run"
      ? [{ target: job.target, expression: job.schedule.expression }]
      : []
  );
}

describe("cron slot expansion (Issue #1733)", () => {
  test("expands lists, ranges and steps", () => {
    expect(expandCronField("*/15", [0, 59])).toEqual([0, 15, 30, 45]);
    expect(expandCronField("3-59/15", [0, 59])).toEqual([3, 18, 33, 48]);
    expect(expandCronField("1-59/2", [0, 59]).length).toBe(30);
    expect(expandCronField("5,17", [0, 59])).toEqual([5, 17]);
    expect(expandCronField("17", [0, 59])).toEqual([17]);
  });

  test("rejects out-of-range fields and unmodelled day restrictions", () => {
    expect(() => expandCronField("61", [0, 59])).toThrow();
    expect(() => expandCronField("*/0", [0, 59])).toThrow();
    expect(() => expressionSlots("0 3 1 * *")).toThrow();
  });

  test("counts the jobs that start in a minute", () => {
    const loads = slotLoads([
      { target: "a", expression: "* * * * *" },
      { target: "b", expression: "*/2 * * * *" },
      { target: "c", expression: "0 3 * * *" }
    ]);

    expect(loads[0]).toEqual({ slot: "03:00", jobs: ["a", "b", "c"] });
    expect(worstCaseConnections(3, 3)).toBe(9);
  });
});

describe("the generated crontab stays inside the connection budget", () => {
  test("worst minute x job pool cap is within the budget and well below max_connections", () => {
    const worst = worstSlot(activeJobs());

    expect(budgetProblems(activeJobs())).toEqual([]);
    expect(worstCaseConnections(worst.jobs.length)).toBeLessThanOrEqual(
      JOB_CONNECTION_BUDGET
    );
    expect(JOB_CONNECTION_BUDGET).toBeLessThan(100 - 20);
  });

  test("validateSchedules reports a budget breach (mutation: pile the jobs on one minute)", () => {
    const { jobs } = collectScheduledJobs(listModules());
    const piled = jobs.map((job) =>
      job.schedule.mode === "cron" &&
      job.schedule.backlog !== "review-before-first-run"
        ? { ...job, schedule: { ...job.schedule, expression: "0 3 * * *" } }
        : job
    );

    expect(validateSchedules(jobs)).toEqual([]);
    expect(validateSchedules(piled).some((p) => p.includes("budget"))).toBe(
      true
    );
  });

  test("an uncapped pool of 20 would have blown the budget (the incident)", () => {
    expect(budgetProblems(activeJobs(), 20).length).toBeGreaterThan(0);
  });

  test("a pool below the floor is reported: the lock connection would starve the handler", () => {
    expect(budgetProblems(activeJobs(), 1).join(" ")).toContain("below");
  });
});

describe("job pool cap in the database client", () => {
  test("caps a job below DATABASE_POOL_MAX and leaves the web server alone", () => {
    expect(resolvePoolMaxForKind("worker", { DATABASE_POOL_MAX: "20" })).toBe(
      20
    );
    expect(
      resolvePoolMaxForKind("worker", {
        DATABASE_POOL_MAX: "20",
        AWCMS_JOB_POOL_MAX: "3"
      })
    ).toBe(3);
    expect(
      resolvePoolMaxForKind("app", {
        DATABASE_POOL_MAX: "20",
        AWCMS_JOB_POOL_MAX: String(DEFAULT_JOB_POOL_MAX)
      })
    ).toBe(DEFAULT_JOB_POOL_MAX);
  });

  test("never raises a pool the operator set lower", () => {
    expect(
      resolvePoolMaxForKind("worker", {
        DATABASE_POOL_MAX_WORKER: "2",
        AWCMS_JOB_POOL_MAX: "5"
      })
    ).toBe(2);
  });

  test("ignores a malformed or sub-floor cap instead of deadlocking a job", () => {
    for (const bad of ["1", "0", "-3", "abc", "2.5", "", " "]) {
      expect(parseJobPoolCap(bad)).toBeUndefined();
      expect(
        resolvePoolMaxForKind("worker", {
          DATABASE_POOL_MAX: "20",
          AWCMS_JOB_POOL_MAX: bad
        })
      ).toBe(20);
    }
    expect(parseJobPoolCap("2")).toBe(2);
  });

  test("run-job.sh writes the cap into the job env and never copies it from the web container", () => {
    const runner = readFileSync("ops/run-job.sh", "utf8");

    expect(runner).toContain("AWCMS_JOB_POOL_MAX=%s");
    expect(runner).toContain('$1 == "AWCMS_JOB_POOL_MAX") next');
  });
});

describe("pending migration detail (schema drift, Issue #1733)", () => {
  test("names the first pending files and the remedy", () => {
    const detail = pendingMigrationsDetail([
      "172_awcms_tax_snapshots_schema.sql",
      "169_awcms_inventory_schema.sql"
    ]);

    expect(detail).toContain("2 migration file(s) not yet applied");
    expect(detail).toContain("172_awcms_tax_snapshots_schema.sql");
    expect(detail).toContain("db:migrate");
  });

  test("truncates a long list", () => {
    const many = Array.from({ length: 9 }, (_, i) => `${i}_x.sql`);

    expect(pendingMigrationsDetail(many)).toContain("+4 more");
  });
});
