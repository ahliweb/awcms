/**
 * Issue #1397 (owner decision of 31 December 2026): run histories, daily
 * rollups, consumer effects and preview sessions get a retention period. What
 * is provable without a database; the deletes themselves are in
 * `tests/integration/operational-history-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";
import {
  OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES,
  WORKER_COLUMN_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { listModules } from "../src/modules";
import type { HighVolumeTableDescriptor } from "../src/modules/_shared/module-contract";
import { purgeCandidates } from "../src/modules/data-lifecycle/domain/purgeable-rows";
import { purgeVisitorAnalyticsData } from "../src/modules/visitor-analytics/application/retention-purge";
import { VISITOR_ANALYTICS_SETTINGS_DEFAULTS } from "../src/modules/visitor-analytics/domain/visitor-analytics-settings";

const TENANT = "a1397000-0000-4000-8000-00000000000a";
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");

const descriptors = listModules().flatMap(
  (module) => module.dataLifecycle ?? []
);

function descriptorOf(table: string): HighVolumeTableDescriptor {
  const found = descriptors.filter((entry) => entry.tableName === table);

  expect({ table, count: found.length }).toEqual({ table, count: 1 });

  return found[0]!;
}

/** Table, cursor column the period counts from, period in days. */
const GENERIC: readonly [string, string, number][] = [
  ["awcms_site_search_index_runs", "finished_at", 90],
  ["awcms_sync_push_batches", "created_at", 90],
  ["awcms_reporting_rebuild_runs", "completed_at", 180],
  ["awcms_reporting_reconciliation_runs", "executed_at", 180],
  ["awcms_domain_event_consumer_effects", "applied_at", 180],
  ["awcms_domain_event_activity_daily", "activity_date", 730],
  ["awcms_theming_preview_sessions", "expires_at", 7]
];

describe("the periods", () => {
  test.each(GENERIC)(
    "%s is purged by the generic engine, counted from %s, after %i days",
    (table, cursorColumn, days) => {
      const descriptor = descriptorOf(table);

      expect(descriptor.executionMode).toBe("generic");
      expect(descriptor.cursorColumn).toBe(cursorColumn);
      expect(descriptor.defaultRetentionDays).toBe(days);
      expect(descriptor.deletion.mode).toBe("hard_delete");
      expect(descriptor.legalHold).toEqual({
        applicable: true,
        precedence: "overrides_retention"
      });
      expect(TABLES_PREDATING_THE_RULE).not.toContain(table);
    }
  );

  test("the daily visit totals keep their own job, 730 days", () => {
    const descriptor = descriptorOf("awcms_visitor_daily_rollups");

    expect(descriptor.executionMode).toBe("delegated");
    expect(descriptor.cursorColumnType).toBe("date");
    expect(descriptor.defaultRetentionDays).toBe(730);
    expect(VISITOR_ANALYTICS_SETTINGS_DEFAULTS.rollupRetentionDays).toBe(730);
    expect(TABLES_PREDATING_THE_RULE).not.toContain(
      "awcms_visitor_daily_rollups"
    );
  });
});

describe("what stays however old", () => {
  const clause = (table: string) =>
    purgeCandidates(descriptorOf(table), TENANT, CUTOFF);

  test("a run that has not finished", () => {
    for (const [table, finished] of [
      ["awcms_site_search_index_runs", ["succeeded", "failed"]],
      ["awcms_reporting_rebuild_runs", ["completed", "failed", "cancelled"]]
    ] as const) {
      const { where, params } = clause(table);

      expect(where).toContain("r.status IN (");
      expect(params.slice(2)).toEqual([...finished]);
    }
  });

  test("the effect marker of an event that can still be delivered again", () => {
    const { where } = clause("awcms_domain_event_consumer_effects");

    expect(where).toContain(
      "NOT EXISTS (SELECT 1 FROM awcms_domain_event_deliveries AS o WHERE o.tenant_id = r.tenant_id AND o.consumer_name = r.consumer_name AND o.event_id = r.event_id)"
    );
  });
});

describe("the legal hold on the daily visit totals", () => {
  test("stops the whole analytics purge", async () => {
    const asked: string[] = [];
    const statements: string[] = [];
    const tx = ((strings: TemplateStringsArray) => {
      statements.push(strings.join("?"));

      return Promise.resolve([]);
    }) as unknown as Bun.SQL;
    const key = descriptorOf("awcms_visitor_daily_rollups").key;

    await purgeVisitorAnalyticsData(
      tx,
      TENANT,
      VISITOR_ANALYTICS_SETTINGS_DEFAULTS,
      new Date(),
      {
        isDescriptorHeld: async (_tx, _tenant, descriptorKey) => {
          asked.push(descriptorKey);

          return descriptorKey === key;
        }
      }
    );

    expect(asked).toContain(key);
    expect(statements).toHaveLength(0);
  });
});

describe("the worker's privileges", () => {
  test("DELETE on every table the engine purges", () => {
    for (const [table] of GENERIC) {
      expect({
        table,
        delete: WORKER_ROLE_GRANTS[table]?.includes("DELETE")
      }).toEqual({ table, delete: true });
    }
  });

  test("never the preview token: the sessions are readable by column only", () => {
    expect(WORKER_ROLE_GRANTS.awcms_theming_preview_sessions).toEqual([
      "DELETE"
    ]);
    expect(WORKER_COLUMN_GRANTS.awcms_theming_preview_sessions).toEqual({
      SELECT: ["id", "tenant_id", "expires_at"]
    });
  });
});

/** SQL or source with comments blanked and whitespace collapsed. */
function flat(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/(--|\/\/)[^\n]*/g, "")
    .replace(/\s+/g, " ");
}

describe("the database floors under the worker's DELETE", () => {
  const sql = flat("sql/1430_awcms_operational_history_retention.sql");

  test("push batches: never younger than 90 days", () => {
    expect(sql).toContain(
      "CREATE POLICY awcms_sync_push_batches_worker_retention_floor ON awcms_sync_push_batches AS RESTRICTIVE FOR DELETE TO awcms_worker USING (created_at < now() - interval '90 days');"
    );
  });

  test("effect markers: never younger than 180 days, never with a delivery", () => {
    expect(sql).toContain(
      "CREATE POLICY awcms_domain_event_consumer_effects_worker_retention_floor ON awcms_domain_event_consumer_effects AS RESTRICTIVE FOR DELETE TO awcms_worker USING ( applied_at < now() - interval '180 days' AND NOT EXISTS ( SELECT 1 FROM awcms_domain_event_deliveries d WHERE d.tenant_id = awcms_domain_event_consumer_effects.tenant_id AND d.consumer_name = awcms_domain_event_consumer_effects.consumer_name AND d.event_id = awcms_domain_event_consumer_effects.event_id ) );"
    );
  });

  test("security:readiness pins both, with the descriptors' own periods", () => {
    expect(
      OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES.map((pin) => [
        pin.table,
        pin.policy,
        pin.role,
        pin.command
      ])
    ).toEqual(
      ["awcms_sync_push_batches", "awcms_domain_event_consumer_effects"].map(
        (table) => [
          table,
          `${table}_worker_retention_floor`,
          "awcms_worker",
          "d"
        ]
      )
    );

    for (const pin of OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES) {
      expect(pin.expression).toContain(
        `'${descriptorOf(pin.table).retentionMinDays} days'::interval`
      );
    }

    expect(flat("scripts/security-readiness.ts")).toContain(
      "for (const pin of OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES) { const finding = await pinPolicyExpression(sql, pin);"
    );
  });
});

describe("the operator guidance", () => {
  test.each([
    "docs/awcms/data-lifecycle.md",
    "docs/awcms/data-lifecycle.id.md"
  ])(
    "%s: the purge is paused around the deploy, and all three sync holds are named",
    (file) => {
      const text = readFileSync(file, "utf8").replace(/\s+/g, " ");
      const section = text.slice(text.indexOf("sql/1430"));

      for (const needed of [
        "deploy/cron/awcms.crontab",
        "data-lifecycle:archive-purge --dry-run",
        "`sync_storage.sync_inbox`",
        "`sync_storage.sync_conflicts`",
        "`sync_storage.sync_push_batches`"
      ]) {
        expect({ needed, found: section.includes(needed) }).toEqual({
          needed,
          found: true
        });
      }
    }
  );
});
