/**
 * Issue #1397, second slice: removed content and configuration, post revisions,
 * removed SSO secrets, module health checks, and the three histories kept
 * forever. What is provable without a database; the deletes themselves are in
 * `tests/integration/content-history-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  BLOG_REVISIONS_PURGE_FLOOR_TRIGGER,
  SOFT_DELETE_RETENTION_FLOOR_POLICIES,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { listModules } from "../src/modules";
import { purgeCandidates } from "../src/modules/data-lifecycle/domain/purgeable-rows";

const TENANT = "a1397100-0000-4000-8000-00000000000a";
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");

const descriptors = listModules().flatMap(
  (module) => module.dataLifecycle ?? []
);
const descriptorOf = (table: string) =>
  descriptors.find((entry) => entry.tableName === table)!;

const SOFT_DELETED = SOFT_DELETE_RETENTION_FLOOR_POLICIES.map(
  (pin) => pin.table
);

const KEPT_FOREVER = [
  "awcms_business_scope_assignment_events",
  "awcms_tenant_status_transitions",
  "awcms_domain_event_replays",
  "awcms_roles",
  "awcms_offices"
];

describe("soft-deleted rows", () => {
  test("thirteen tables, each counted from deleted_at, never under 180 days", () => {
    expect(SOFT_DELETED).toHaveLength(13);

    for (const table of SOFT_DELETED) {
      const descriptor = descriptorOf(table);

      expect({
        table,
        cursor: descriptor.cursorColumn,
        min: descriptor.retentionMinDays,
        standard: descriptor.defaultRetentionDays,
        hold: descriptor.legalHold.applicable
      }).toEqual({
        table,
        cursor: "deleted_at",
        min: 180,
        standard: 180,
        hold: true
      });
      expect(WORKER_ROLE_GRANTS[table]).toContain("DELETE");
    }
  });

  test("a secret-bearing table is not readable as a whole by the worker", () => {
    expect(WORKER_ROLE_GRANTS.awcms_auth_providers).toEqual(["DELETE"]);
  });
});

describe("post revisions", () => {
  test("only a post revision with 50 newer ones of its own article", () => {
    const { where, params } = purgeCandidates(
      descriptorOf("awcms_blog_revisions"),
      TENANT,
      CUTOFF
    );

    expect(where).toContain("r.resource_type IN (");
    expect(where).toContain(
      "EXISTS (SELECT 1 FROM awcms_blog_revisions AS o WHERE o.tenant_id = r.tenant_id AND o.resource_type = r.resource_type AND o.resource_id = r.resource_id AND o.revision_number > r.revision_number OFFSET $"
    );
    expect(params.slice(2)).toEqual(["post", 49]);
  });
});

describe("the pinned revision floor", () => {
  test("is the body sql/1450 creates", () => {
    const flat = (value: string) => value.replace(/\s+/g, " ").trim();
    const body = readFileSync(
      "sql/1450_awcms_content_history_retention.sql",
      "utf8"
    ).split("$function$")[1]!;

    expect(flat(BLOG_REVISIONS_PURGE_FLOOR_TRIGGER.body)).toBe(flat(body));
  });
});

describe("tables kept forever", () => {
  test("select no row, and the worker has no DELETE on them", () => {
    for (const table of KEPT_FOREVER) {
      const descriptor = descriptorOf(table);

      expect(descriptor.purgeableRows?.rows).toBe("none");
      expect(WORKER_ROLE_GRANTS[table] ?? []).not.toContain("DELETE");
    }
  });
});
