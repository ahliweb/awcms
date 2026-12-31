/**
 * Retention floor of financial records (Issue #1447, owner decision of
 * 27 December 2026): 10 years counted from the END of the financial year of the
 * row. A descriptor window is counted in days from the row, so it has to cover a
 * row written on the first day of a financial year.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { listModules } from "../src/modules";
import { planLifecycleDryRun } from "../src/modules/data-lifecycle/application/dry-run-planner";
import { purgeCandidates } from "../src/modules/data-lifecycle/domain/purgeable-rows";
import { validateLifecycleDescriptorShape } from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import { FINANCIAL_RECORD_RETENTION_DAYS } from "../src/modules/_shared/financial-record-retention";

const DAY_MS = 24 * 60 * 60 * 1000;
const MODULES = ["hr_workforce", "inventory", "procurement"];

const descriptors = listModules()
  .filter((module) => MODULES.includes(module.key))
  .flatMap((module) => module.dataLifecycle ?? []);
const financial = descriptors.filter(
  (descriptor) => descriptor.retentionClass === "financial_tax"
);

/** Whole days from the first day of a financial year to its end plus 10 years. */
function daysNeeded(year: number, startMonth: number): number {
  const first = Date.UTC(year, startMonth, 1);
  // The first instant AFTER the last day of the tenth year following the FY.
  const release = Date.UTC(year + 11, startMonth, 1);

  return Math.round((release - first) / DAY_MS);
}

describe("retention floor of financial records", () => {
  test("covers a first-day row of any 12-month financial year", () => {
    let longest = 0;

    for (let year = 2020; year <= 2060; year += 1) {
      for (let month = 0; month < 12; month += 1) {
        longest = Math.max(longest, daysNeeded(year, month));
      }
    }

    expect(FINANCIAL_RECORD_RETENTION_DAYS).toBe(longest);
  });

  // Their period starts when the employment ends, which may be decades after the
  // row was written, so a ceiling counted from the row would be too low.
  const COUNTED_FROM_END_OF_EMPLOYMENT = [
    "hr_workforce.employments",
    "hr_workforce.employment_terms"
  ];

  test("an employment record has the floor but no 4018-day ceiling", () => {
    const records = financial.filter((descriptor) =>
      COUNTED_FROM_END_OF_EMPLOYMENT.includes(descriptor.key)
    );

    expect(records).toHaveLength(2);

    for (const descriptor of records) {
      expect(descriptor.retentionMinDays).toBe(FINANCIAL_RECORD_RETENTION_DAYS);
      expect(descriptor.defaultRetentionDays).toBe(
        FINANCIAL_RECORD_RETENTION_DAYS
      );
      expect(descriptor.retentionMaxDays).toBeGreaterThanOrEqual(36500);
      expect(descriptor.partition.rationale).toContain("end of the employment");
    }
  });

  test("applies to the minimum, the default and the maximum", () => {
    expect(financial.length).toBeGreaterThan(0);

    for (const descriptor of financial.filter(
      (each) => !COUNTED_FROM_END_OF_EMPLOYMENT.includes(each.key)
    )) {
      expect([
        descriptor.key,
        descriptor.retentionMinDays,
        descriptor.defaultRetentionDays,
        descriptor.retentionMaxDays
      ]).toEqual([
        descriptor.key,
        FINANCIAL_RECORD_RETENTION_DAYS,
        FINANCIAL_RECORD_RETENTION_DAYS,
        FINANCIAL_RECORD_RETENTION_DAYS
      ]);
    }
  });

  test("covers raw attendance rows, counted from when they happened", () => {
    const events = descriptors.find(
      (descriptor) => descriptor.key === "hr_workforce.attendance_events"
    )!;

    expect(events.cursorColumn).toBe("occurred_at");
    expect(events.retentionMinDays).toBe(FINANCIAL_RECORD_RETENTION_DAYS);
  });

  test("leaves the location verdicts at 30, 90 and 180 days", () => {
    const verdicts = descriptors.find(
      (descriptor) =>
        descriptor.key === "hr_workforce.attendance_location_evidence"
    )!;

    expect([
      verdicts.retentionMinDays,
      verdicts.defaultRetentionDays,
      verdicts.retentionMaxDays
    ]).toEqual([30, 90, 180]);
  });

  test("none of these rows has a purge: the engine only counts them", () => {
    for (const descriptor of financial) {
      expect([descriptor.key, descriptor.executionMode]).toEqual([
        descriptor.key,
        "delegated"
      ]);
    }
  });

  test("a shorter window asked for is raised to the floor", async () => {
    const now = new Date("2040-01-01T00:00:00.000Z");
    const tx = {
      unsafe: async () => [{ count: 0 }]
    } as unknown as Bun.SQL;

    for (const descriptor of financial) {
      for (const asked of [undefined, 1, 2555, 3650]) {
        const plan = await planLifecycleDryRun(
          tx,
          descriptor,
          "00000000-0000-4000-8000-000000000001",
          [],
          now,
          asked
        );

        expect([descriptor.key, asked, plan.cutoffAt.getTime()]).toEqual([
          descriptor.key,
          asked,
          now.getTime() - FINANCIAL_RECORD_RETENTION_DAYS * DAY_MS
        ]);
      }
    }
  });
});

describe("tax snapshots: the one financial record the engine really purges", () => {
  const snapshots = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((descriptor) => descriptor.key === "tax.snapshots")!;
  const migration = () =>
    readFileSync("sql/1130_awcms_tax_snapshots_retention_floor.sql", "utf8");

  test("the minimum is the floor, the default two days later, a longer window possible", () => {
    // The generic purge takes its cutoff from the default, with or without
    // sql/1130 applied.
    expect(snapshots.executionMode).toBe("generic");
    expect(snapshots.retentionMinDays).toBe(FINANCIAL_RECORD_RETENTION_DAYS);
    // The job takes its cutoff from the application clock and the trigger reads
    // the database clock. One refused row rolls its whole batch back.
    expect(snapshots.defaultRetentionDays).toBe(
      FINANCIAL_RECORD_RETENTION_DAYS + 2
    );
    expect(snapshots.retentionMaxDays).toBeGreaterThan(
      FINANCIAL_RECORD_RETENTION_DAYS
    );
  });

  test("a shorter window asked for is raised to the floor", async () => {
    const now = new Date("2040-01-01T00:00:00.000Z");
    // Archivable, so the planner also reads the archive manifests by tagged
    // template.
    const tx = Object.assign(async () => [], {
      unsafe: async () => [{ count: 0 }]
    }) as unknown as Bun.SQL;
    const plan = await planLifecycleDryRun(
      tx,
      snapshots,
      "00000000-0000-4000-8000-000000000001",
      [],
      now,
      1826
    );

    expect(plan.cutoffAt.getTime()).toBe(
      now.getTime() - FINANCIAL_RECORD_RETENTION_DAYS * DAY_MS
    );
  });

  test("the database refuses a delete below the same number of days", () => {
    const intervals = [...migration().matchAll(/interval '(\d+) days'/g)].map(
      (match) => Number(match[1])
    );

    expect(intervals).toEqual([FINANCIAL_RECORD_RETENTION_DAYS]);
  });

  test("the database also counts from the tax date", () => {
    expect(migration()).toContain(
      `OLD.tax_date + ${FINANCIAL_RECORD_RETENTION_DAYS} <`
    );
  });

  test("the replaced function keeps its pinned search_path", () => {
    expect(migration()).toContain(
      "SET search_path = pg_catalog, public, pg_temp"
    );
  });
});

describe("the floor holds for every module", () => {
  const all = listModules().flatMap((module) => module.dataLifecycle ?? []);
  const fake = all.find((descriptor) => descriptor.key === "tax.snapshots")!;
  const messages = (bounds: Partial<typeof fake>): string =>
    validateLifecycleDescriptorShape(
      bounds.ownerModuleKey ?? fake.ownerModuleKey,
      {
        ...fake,
        ...bounds
      }
    )
      .map((issue) => issue.message)
      .join(" ");

  test("every registered financial_tax descriptor starts at the floor or later", () => {
    for (const descriptor of all) {
      if (descriptor.retentionClass !== "financial_tax") continue;
      // `messages` starts from tax.snapshots: its row statement (#2434) is not
      // the statement of a descriptor that makes none.
      const own = { purgeableRows: undefined, ...descriptor };
      expect([descriptor.key, messages(own)]).toEqual([descriptor.key, ""]);
      expect(descriptor.retentionMinDays).toBeGreaterThanOrEqual(
        FINANCIAL_RECORD_RETENTION_DAYS
      );
    }
  });

  test.each([
    ["a shorter minimum", { retentionMinDays: 3650 }],
    [
      "a shorter default",
      { retentionMinDays: 4018, defaultRetentionDays: 3650 }
    ]
  ])(
    "the registry refuses a financial_tax descriptor with %s",
    (_label, bounds) => {
      expect(messages(bounds)).toContain("financial_tax");
    }
  );

  test("another class is not held to it", () => {
    expect(
      messages({
        retentionClass: "system_event",
        retentionMinDays: 30,
        defaultRetentionDays: 30
      })
    ).not.toContain("financial_tax");
  });
});

describe("the purge of tax snapshots asks what the database asks", () => {
  const snapshots = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((descriptor) => descriptor.key === "tax.snapshots")!;

  // One row that the trigger of sql/1130 refuses rolls its whole batch back, so
  // the purge must not select a row whose tax date is still inside the period.
  test("a row goes only when its tax date is past the cutoff as well", () => {
    const cutoff = new Date("2026-01-01T00:00:00Z");
    const { where } = purgeCandidates(snapshots, "tenant", cutoff);

    expect(where).toContain("r.created_at < $2::timestamptz");
    expect(where).toContain("r.tax_date < $2::timestamptz");
    // On its last day the database still refuses the row, and the cutoff comes
    // from another clock: the default has to stay above the floor.
    expect(snapshots.defaultRetentionDays).toBe(
      FINANCIAL_RECORD_RETENTION_DAYS + 2
    );
  });
});
