/**
 * Retention of `awcms_visitor_sessions` (Issue #1686, owner decision K19 of
 * 6 December 2026, class "Telemetri": anonymise after 90 days, delete after 13
 * months, keep the rollups). Everything provable WITHOUT a database:
 *
 *   - the two windows are clamped to the bounds the database floor enforces, so
 *     an env value can never ask the worker for something `sql/610` refuses;
 *   - the module's `dataLifecycle` descriptor, `session-retention-windows.ts` and
 *     the migration text say the SAME numbers (they are three copies of one fact,
 *     and a copy that drifts is a retention control that no longer matches the
 *     owner's decision);
 *   - the purge statements carry the same sentinel prefix the migration's guard
 *     and partial index read, and never touch the rollup table in the steps that
 *     anonymise or delete sessions;
 *   - the ledger no longer lists the table, and still lists the rollup table.
 *
 * What the database does with them is `tests/integration/
 * visitor-analytics-session-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { visitorAnalyticsModule } from "../src/modules/visitor-analytics/module";
import {
  ANONYMIZED_VISITOR_KEY_PREFIX,
  SESSION_ANONYMIZE_MIN_DAYS,
  SESSION_RETENTION_MAX_DAYS,
  SESSION_RETENTION_MIN_DAYS,
  resolveSessionRetentionWindows
} from "../src/modules/visitor-analytics/domain/session-retention-windows";
import {
  VISITOR_ANALYTICS_SETTINGS_DEFAULTS,
  resolveVisitorAnalyticsSettings
} from "../src/modules/visitor-analytics/domain/visitor-analytics-settings";
import { purgeVisitorAnalyticsData } from "../src/modules/visitor-analytics/application/retention-purge";
import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

describe("session retention windows", () => {
  test("the defaults are the owner's decision: 90 days and 13 months", () => {
    expect(VISITOR_ANALYTICS_SETTINGS_DEFAULTS.sessionAnonymizeAfterDays).toBe(
      90
    );
    expect(VISITOR_ANALYTICS_SETTINGS_DEFAULTS.sessionRetentionDays).toBe(395);
    expect(
      resolveSessionRetentionWindows(VISITOR_ANALYTICS_SETTINGS_DEFAULTS)
    ).toEqual({ anonymizeAfterDays: 90, deleteAfterDays: 395 });
  });

  test("a value below the floor is held to the floor, never through it", () => {
    expect(
      resolveSessionRetentionWindows({
        sessionAnonymizeAfterDays: 7,
        sessionRetentionDays: 30
      })
    ).toEqual({ anonymizeAfterDays: 90, deleteAfterDays: 395 });
  });

  test("a value above the ceiling is held to the ceiling", () => {
    expect(
      resolveSessionRetentionWindows({
        sessionAnonymizeAfterDays: 90,
        sessionRetentionDays: 5000
      }).deleteAfterDays
    ).toBe(SESSION_RETENTION_MAX_DAYS);
  });

  test("a row is anonymised before it is deleted, never after", () => {
    const windows = resolveSessionRetentionWindows({
      sessionAnonymizeAfterDays: 600,
      sessionRetentionDays: 400
    });

    expect(windows.deleteAfterDays).toBe(400);
    expect(windows.anonymizeAfterDays).toBe(400);
    expect(windows.anonymizeAfterDays).toBeLessThanOrEqual(
      windows.deleteAfterDays
    );
  });

  test("a non-finite value (a caller that bypassed the env resolver) falls to the floor", () => {
    expect(
      resolveSessionRetentionWindows({
        sessionAnonymizeAfterDays: Number.NaN,
        sessionRetentionDays: Number.POSITIVE_INFINITY
      })
    ).toEqual({ anonymizeAfterDays: 90, deleteAfterDays: 395 });
  });

  test("the env resolver reads both variables and falls back on garbage", () => {
    const settings = resolveVisitorAnalyticsSettings({
      VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS: "120",
      VISITOR_ANALYTICS_SESSION_RETENTION_DAYS: "not-a-number"
    } as unknown as NodeJS.ProcessEnv);

    expect(settings.sessionAnonymizeAfterDays).toBe(120);
    expect(settings.sessionRetentionDays).toBe(395);
  });
});

describe("the three copies of the numbers agree", () => {
  const descriptor = visitorAnalyticsModule.dataLifecycle?.find(
    (entry) => entry.key === "visitor_analytics.visitor_sessions"
  );
  const migration = read("sql/610_awcms_visitor_sessions_retention.sql");

  test("the descriptor exists, is delegated and names the retention job", () => {
    expect(descriptor).toBeDefined();
    expect(descriptor?.tableName).toBe("awcms_visitor_sessions");
    expect(descriptor?.executionMode).toBe("delegated");
    expect(descriptor?.existingAdopter?.jobCommand).toBe(
      "bun run analytics:purge"
    );
    expect(descriptor?.cursorColumn).toBe("last_seen_at");
    expect(descriptor?.archive.archivable).toBe(false);
  });

  test("the descriptor bounds equal the windows module", () => {
    expect(descriptor?.retentionMinDays).toBe(SESSION_RETENTION_MIN_DAYS);
    expect(descriptor?.defaultRetentionDays).toBe(SESSION_RETENTION_MIN_DAYS);
    expect(descriptor?.retentionMaxDays).toBe(SESSION_RETENTION_MAX_DAYS);
  });

  test("the migration's worker floors equal the windows module", () => {
    expect(migration).toContain(
      `USING (last_seen_at < now() - interval '${SESSION_RETENTION_MIN_DAYS} days')`
    );
    expect(migration).toContain(
      `OLD.last_seen_at >= now() - interval '${SESSION_ANONYMIZE_MIN_DAYS} days'`
    );
  });

  test("the sentinel prefix is the same literal in the purge, the guard and the partial index", () => {
    const purge = read(
      "src/modules/visitor-analytics/application/retention-purge.ts"
    );

    expect(ANONYMIZED_VISITOR_KEY_PREFIX).toBe("anonymized:");
    expect(purge).toContain("visitor_key_hash NOT LIKE 'anonymized:%'");
    // The guard pins the EXACT shape the purge writes ('anonymized:' + a
    // lowercase uuid), not just the prefix (audit LOW-1 of PR #1764): any
    // other payload after the prefix would be a covert write channel.
    expect(migration).toContain(
      "NEW.visitor_key_hash !~ '^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'"
    );
    expect(purge).toContain("gen_random_uuid()::text");
    expect(migration).toContain(
      "WHERE visitor_key_hash NOT LIKE 'anonymized:%'"
    );
  });

  test("the worker's UPDATE grant does not name any column an age floor rests on", () => {
    const grant = migration.match(
      /GRANT UPDATE \(([^)]*)\) ON awcms_visitor_sessions TO awcms_worker/
    );

    expect(grant).not.toBeNull();

    const columns = grant![1]!.split(",").map((column) => column.trim());

    for (const forbidden of [
      "last_seen_at",
      "first_seen_at",
      "created_at",
      "tenant_id",
      "id"
    ]) {
      expect(columns).not.toContain(forbidden);
    }

    expect(migration).toContain(
      "REVOKE UPDATE ON awcms_visitor_sessions FROM awcms_worker"
    );
  });
});

describe("the purge never reaches the rollups through the session steps", () => {
  test("only the rollup statement names the rollup table", async () => {
    const statements: string[] = [];
    const run = (strings: TemplateStringsArray) => {
      statements.push(strings.join(" ? ").replace(/\s+/g, " ").trim());

      return Promise.resolve([]);
    };

    await purgeVisitorAnalyticsData(
      run as unknown as Bun.SQL,
      "11111111-1111-4111-8111-111111111111",
      VISITOR_ANALYTICS_SETTINGS_DEFAULTS,
      new Date(),
      { isDescriptorHeld: async () => false }
    );

    const rollup = statements.filter((text) =>
      text.includes("awcms_visitor_daily_rollups")
    );
    const sessions = statements.filter(
      (text) =>
        text.includes("UPDATE awcms_visitor_sessions") ||
        text.includes("DELETE FROM awcms_visitor_sessions")
    );

    expect(rollup).toHaveLength(1);
    expect(rollup[0]).toContain("DELETE FROM awcms_visitor_daily_rollups");
    // raw-detail clear, anonymise, delete
    expect(sessions).toHaveLength(3);

    for (const text of sessions) {
      expect(text).not.toContain("rollup");
      // every cutoff is the DATABASE clock, not an application timestamp
      expect(text).toContain("now() - make_interval(days =>");
    }
  });

  test("a hold on EITHER descriptor of the module stops every step", async () => {
    for (const heldKey of [
      "visitor_analytics.visit_events",
      "visitor_analytics.visitor_sessions"
    ]) {
      const statements: string[] = [];
      const run = (strings: TemplateStringsArray) => {
        statements.push(strings.join(" ? "));

        return Promise.resolve([]);
      };

      const result = await purgeVisitorAnalyticsData(
        run as unknown as Bun.SQL,
        "11111111-1111-4111-8111-111111111111",
        VISITOR_ANALYTICS_SETTINGS_DEFAULTS,
        new Date(),
        { isDescriptorHeld: async (_tx, _tenant, key) => key === heldKey }
      );

      expect(statements).toHaveLength(0);
      expect(result).toEqual({
        eventsDeleted: 0,
        sessionsRawDetailCleared: 0,
        sessionsAnonymized: 0,
        sessionsDeleted: 0,
        rollupsDeleted: 0,
        hasMore: false
      });
    }
  });
});

describe("the ledger", () => {
  test("no longer lists awcms_visitor_sessions (it shrank)", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain("awcms_visitor_sessions");
  });

  test("no longer lists the rollup table either: it has its own period (#1397)", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain(
      "awcms_visitor_daily_rollups"
    );
  });
});
