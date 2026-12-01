import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { purgeAllTenants } from "../scripts/crm-follow-up-retention-purge";

import {
  CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS,
  CRM_FOLLOW_UP_RETENTION_MAX_DAYS,
  CRM_FOLLOW_UP_RETENTION_MIN_DAYS,
  clampCrmFollowUpRetentionDays
} from "../src/modules/crm-follow-up/domain/crm-follow-up-lifecycle";

describe("closed-task retention window (Issue #1485, K19.8)", () => {
  test("the owner's twelve months is the default AND the floor", () => {
    expect(CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS).toBe(365);
    expect(CRM_FOLLOW_UP_RETENTION_MIN_DAYS).toBe(365);
  });

  test("the window never goes below the database floor or above the maximum", () => {
    expect(clampCrmFollowUpRetentionDays(30)).toBe(365);
    expect(clampCrmFollowUpRetentionDays(-5)).toBe(365);
    expect(clampCrmFollowUpRetentionDays(Number.NaN)).toBe(365);
    expect(clampCrmFollowUpRetentionDays(730.9)).toBe(730);
    expect(clampCrmFollowUpRetentionDays(100_000)).toBe(
      CRM_FOLLOW_UP_RETENTION_MAX_DAYS
    );
  });

  test("the purge measures the window on the database clock, never the application's", () => {
    const source = readFileSync(
      "src/modules/crm-follow-up/application/crm-follow-up-retention-purge.ts",
      "utf8"
    ).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

    expect(source).toContain("transaction_timestamp()");
    expect(source).toContain("make_interval(days =>");
    expect(source).not.toMatch(/new Date\(\)|Date\.now\(/);
  });

  test("the application floor equals the database floor in sql/466 (they must move together)", () => {
    const sql = readFileSync(
      "sql/466_awcms_crm_follow_up_retention.sql",
      "utf8"
    );
    const windows = sql.match(/interval '(\d+) days'/g) ?? [];

    expect(windows.length).toBeGreaterThanOrEqual(6);

    for (const window of windows) {
      expect(window).toBe(
        `interval '${CRM_FOLLOW_UP_RETENTION_MIN_DAYS} days'`
      );
    }
  });
});

describe("the scheduled run reports failure (Issue #1485)", () => {
  const fakeSql = ((strings: TemplateStringsArray) =>
    Promise.resolve(
      strings.join("").includes("awcms_tenants")
        ? [{ id: "t1" }, { id: "t2" }, { id: "t3" }]
        : []
    )) as unknown as Bun.SQL;
  const empty = {
    purgedTasks: 0,
    purgedActions: 0,
    purgedNotifications: 0,
    held: false
  };

  test("a tenant that throws is counted, the others still run, and the caller can exit non-zero", async () => {
    const seen: string[] = [];
    // The failing tenant is logged through logScriptFailure, which sets
    // process.exitCode = 1 for the scheduler. Restore it so this test does not
    // fail the whole `bun test` process with every test passing.
    const previousExitCode = process.exitCode;
    let totals: Awaited<ReturnType<typeof purgeAllTenants>>;

    try {
      totals = await purgeAllTenants(fakeSql, "corr", async (_sql, id) => {
        seen.push(id);

        if (id === "t2") throw new Error("boom");

        return empty;
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }

    expect(seen).toEqual(["t1", "t2", "t3"]);
    expect(totals.failedTenants).toBe(1);
  });

  test("a clean run has no failed tenants, and a held tenant stops its own passes", async () => {
    let calls = 0;
    const totals = await purgeAllTenants(fakeSql, "corr", async () => {
      calls += 1;

      return { ...empty, held: true };
    });

    expect(totals.failedTenants).toBe(0);
    expect(totals.heldTenants).toBe(3);
    expect(calls).toBe(3);
  });

  test("main sets process.exitCode = 1 when a tenant failed", () => {
    const source = readFileSync(
      "scripts/crm-follow-up-retention-purge.ts",
      "utf8"
    );

    expect(source).toMatch(/failedTenants > 0\) process\.exitCode = 1/);
  });
});
