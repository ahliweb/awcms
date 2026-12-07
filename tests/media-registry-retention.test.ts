/**
 * Issue #1819: the 180 days are one number in four places (the domain constant,
 * the descriptor, the SQL floor, the purge statement). They must not drift.
 *
 * Pure: reads sources and the module registry.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import { MEDIA_REGISTRY_RETENTION_DAYS } from "../src/modules/media-library/domain/media-registry-retention";

const ROOT = join(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

describe("media registry retention window", () => {
  test("is 180 days, the owner decision of 7 December 2026", () => {
    expect(MEDIA_REGISTRY_RETENTION_DAYS).toBe(180);
  });

  test("the descriptor's min, default and max all equal it (a tenant cannot shorten what the database refuses)", () => {
    const descriptor = listModules()
      .find((module) => module.key === "media_library")!
      .dataLifecycle!.find(
        (entry) => entry.key === "media_library.news_media_objects"
      )!;

    expect(descriptor.executionMode).toBe("delegated");
    expect(descriptor.cursorColumn).toBe("deleted_at");
    expect(descriptor.retentionMinDays).toBe(MEDIA_REGISTRY_RETENTION_DAYS);
    expect(descriptor.defaultRetentionDays).toBe(MEDIA_REGISTRY_RETENTION_DAYS);
    expect(descriptor.retentionMaxDays).toBe(MEDIA_REGISTRY_RETENTION_DAYS);
    expect(descriptor.existingAdopter?.jobCommand).toBe(
      "bun run news-media:reconcile"
    );
  });

  test("the SQL floor and the document function use the same number", () => {
    const sql = read("sql/870_awcms_media_registry_retention.sql");
    const intervals = [...sql.matchAll(/interval '(\d+) days'/g)].map((match) =>
      Number(match[1])
    );

    // The floor and the document function; nothing else in the file is an age.
    expect(intervals.length).toBe(2);
    for (const days of intervals) {
      expect(days).toBe(MEDIA_REGISTRY_RETENTION_DAYS);
    }
  });

  test("the purge compares with the DATABASE clock and never calls R2", () => {
    const source = read(
      "src/modules/media-library/application/media-registry-purge.ts"
    );

    expect(source).toContain("now() - make_interval(days =>");
    expect(source).not.toMatch(/new Date\(|Date\.now\(/);
    expect(source).not.toMatch(/r2|R2Client|deleteObject/);
  });
});
