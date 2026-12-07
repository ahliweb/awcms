/**
 * Issue #1767 (audit of #1764, MEDIUM-1 and LOW-3): event and raw-detail
 * retention never outlive the EFFECTIVE session anonymise window, refused at env
 * validation and clamped again in the pure domain, so an absurd value never
 * reaches `make_interval`. Pure, no database.
 */
import { describe, expect, test } from "bun:test";

import {
  effectiveAnonymizeAfterDays,
  eventRetentionBoundProblems,
  resolveEventRetentionWindows
} from "../src/modules/visitor-analytics/domain/session-retention-windows";
import { purgeVisitorAnalyticsData } from "../src/modules/visitor-analytics/application/retention-purge";
import { validateEnv } from "../scripts/validate-env";

const base = {
  APP_ENV: "development",
  APP_URL: "http://localhost:4321",
  DATABASE_URL: "postgres://u:p@localhost:5432/db"
};

const defaults = {
  eventRetentionDays: 90,
  rawDetailRetentionDays: 30,
  sessionAnonymizeAfterDays: 90,
  sessionRetentionDays: 395
};

const problemsFor = (extra: Record<string, string>): string[] =>
  validateEnv({ ...base, ...extra }).filter((p) =>
    /EVENT_RETENTION|RAW_DETAIL_RETENTION/.test(p)
  );

describe("env validation (refuses at validation, not in SQL)", () => {
  test("the shipped defaults are clean", () => {
    expect(problemsFor({})).toEqual([]);
  });

  test("exactly at the bound passes, one over is refused", () => {
    expect(
      problemsFor({
        VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "90",
        VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS: "90"
      })
    ).toEqual([]);

    const over = problemsFor({
      VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "91",
      VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS: "91"
    });

    expect(over).toHaveLength(2);
    expect(over[0]).toContain("VISITOR_ANALYTICS_EVENT_RETENTION_DAYS");
    expect(over[0]).toContain("<= 90");
    expect(over[1]).toContain("VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS");
  });

  test("the scenario of the audit (730) and an absurd value are refused", () => {
    expect(
      problemsFor({ VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "730" })
    ).toHaveLength(1);
    expect(
      problemsFor({ VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS: "3000000" })
    ).toHaveLength(1);
  });

  test("the bound follows an operator-lengthened anonymise window", () => {
    const env = {
      VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS: "120",
      VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "120"
    };

    expect(problemsFor(env)).toEqual([]);
    expect(
      problemsFor({ ...env, VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "121" })
    ).toHaveLength(1);
  });

  test("an anonymise window below the floor does not lower the bound under 90", () => {
    expect(
      problemsFor({
        VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS: "30",
        VISITOR_ANALYTICS_EVENT_RETENTION_DAYS: "90"
      })
    ).toEqual([]);
  });
});

describe("pure bound", () => {
  test("effective window mirrors the session resolver (floor 90, cap by delete window)", () => {
    expect(
      effectiveAnonymizeAfterDays({
        sessionAnonymizeAfterDays: 30,
        sessionRetentionDays: 395
      })
    ).toBe(90);
    expect(
      effectiveAnonymizeAfterDays({
        sessionAnonymizeAfterDays: 9999,
        sessionRetentionDays: 395
      })
    ).toBe(395);
  });

  test("problems are empty at the bound and for unset values", () => {
    expect(
      eventRetentionBoundProblems({
        ...defaults,
        eventRetentionDays: 90,
        rawDetailRetentionDays: undefined
      })
    ).toEqual([]);
    expect(
      eventRetentionBoundProblems({ ...defaults, eventRetentionDays: 91 })
    ).toHaveLength(1);
  });
});

describe("defensive clamp in the domain", () => {
  test("at the bound is kept, above is clamped, below one day and NaN fall safe", () => {
    expect(resolveEventRetentionWindows(defaults)).toEqual({
      eventRetentionDays: 90,
      rawDetailRetentionDays: 30
    });
    expect(
      resolveEventRetentionWindows({
        ...defaults,
        eventRetentionDays: 91,
        rawDetailRetentionDays: 3000000
      })
    ).toEqual({ eventRetentionDays: 90, rawDetailRetentionDays: 90 });
    expect(
      resolveEventRetentionWindows({
        ...defaults,
        eventRetentionDays: 0,
        rawDetailRetentionDays: Number.NaN
      })
    ).toEqual({ eventRetentionDays: 1, rawDetailRetentionDays: 90 });
    expect(
      resolveEventRetentionWindows({
        ...defaults,
        eventRetentionDays: Number.POSITIVE_INFINITY
      }).eventRetentionDays
    ).toBe(90);
  });
});

describe("the purge applies the clamp before SQL", () => {
  test("an absurd raw-detail value never reaches make_interval and the event cutoff is within the window", async () => {
    const bound: unknown[][] = [];
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      void strings;
      bound.push(values);

      return Promise.resolve([]);
    }) as unknown as Bun.SQL;
    const now = new Date("2026-12-07T00:00:00.000Z");

    await purgeVisitorAnalyticsData(
      tx,
      "tenant",
      {
        ...defaults,
        eventRetentionDays: 730,
        rawDetailRetentionDays: 3000000,
        rollupRetentionDays: 730
      },
      now,
      { isDescriptorHeld: async () => false } as never
    );

    const flat = bound.flat();

    expect(flat).not.toContain(3000000);
    const cutoffs = flat.filter((v): v is Date => v instanceof Date);

    // oldest allowed event is `now - 90 days`, not `now - 730 days`.
    expect(
      cutoffs.some((d) => d.getTime() === now.getTime() - 90 * 86_400_000)
    ).toBe(true);
    expect(
      cutoffs.some((d) => d.getTime() === now.getTime() - 730 * 86_400_000)
    ).toBe(false);
  });
});
