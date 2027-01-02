/**
 * Retention of `awcms_sync_inbox` and `awcms_sync_conflicts` (Issue #1695,
 * epic #1397; owner decisions of 6 and 10 December 2026, class
 * "Antrean/arsip"): inbox rows go 90 days after `received_at`, resolved
 * conflicts 90 days after `resolved_at`, an open conflict never.
 *
 * Pure: registry + source text + `sql/`. The behaviour, as the real
 * `awcms_worker` role, is in `tests/integration/sync-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { syncStorageModule } from "../src/modules/sync-storage/module";
import {
  SYNC_RETENTION_DAYS,
  SYNC_RETENTION_PURGE_BATCH_LIMIT
} from "../src/modules/sync-storage/application/sync-retention-purge";
import { stripComments } from "../scripts/lib/source-text";
import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";
import {
  GUARDED_TABLE_TRIGGER_SETS,
  RETIRED_TENANT_TABLE_PRIVILEGES,
  SYNC_CONFLICTS_RESOLVE_TRIGGERS,
  SYNC_RETENTION_FLOOR_POLICIES,
  WORKER_COLUMN_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";

const MIGRATION = readFileSync("sql/990_awcms_sync_retention.sql", "utf8");
const PURGE = readFileSync(
  "src/modules/sync-storage/application/sync-retention-purge.ts",
  "utf8"
);
const JOB = readFileSync("scripts/sync-retention-purge.ts", "utf8");

/** SQL with its comments blanked, so prose naming a statement is not mistaken for one. */
function code(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

describe("the migration", () => {
  const sql = code(MIGRATION);

  test("grants the worker column-only SELECT and DELETE, never INSERT or UPDATE", () => {
    expect(sql).toContain(
      "GRANT SELECT (id, tenant_id, received_at) ON awcms_sync_inbox TO awcms_worker;"
    );
    expect(sql).toContain(
      "GRANT SELECT (id, tenant_id, status, resolved_at)\n  ON awcms_sync_conflicts TO awcms_worker;"
    );
    expect(sql).toContain("GRANT DELETE ON awcms_sync_inbox TO awcms_worker;");
    expect(sql).toContain(
      "GRANT DELETE ON awcms_sync_conflicts TO awcms_worker;"
    );
    expect(sql).not.toMatch(/GRANT\s+(INSERT|UPDATE|ALL)/i);
    // The columns the owner holds as unknown-PII are not readable by the worker.
    expect(sql).not.toContain("payload_json");
    expect(sql).not.toContain("resolution_note");
  });

  test("starts from nothing, so the end state does not depend on an earlier grant", () => {
    expect(sql).toContain("REVOKE ALL ON awcms_sync_inbox FROM awcms_worker;");
    expect(sql).toContain(
      "REVOKE ALL ON awcms_sync_conflicts FROM awcms_worker;"
    );
  });

  test("each floor is RESTRICTIVE, FOR DELETE, TO awcms_worker, with the owner's predicate", () => {
    const inbox = sql.match(
      /CREATE POLICY awcms_sync_inbox_worker_retention_floor[\s\S]*?;/
    )![0];
    const conflicts = sql.match(
      /CREATE POLICY awcms_sync_conflicts_worker_retention_floor[\s\S]*?;/
    )![0];

    for (const policy of [inbox, conflicts]) {
      expect(policy).toContain("AS RESTRICTIVE");
      expect(policy).toContain("FOR DELETE");
      expect(policy).toContain("TO awcms_worker");
    }

    expect(inbox).toContain("USING (received_at < now() - interval '90 days')");
    // The status condition is what keeps an open conflict out of reach.
    expect(conflicts).toContain(
      "USING (status = 'resolved' AND resolved_at < now() - interval '90 days')"
    );
  });

  test("does not turn RLS off or weaken it", () => {
    expect(sql).not.toMatch(
      /NO FORCE|DISABLE ROW LEVEL|DROP POLICY\s+(?!IF EXISTS awcms_sync_(inbox|conflicts)_worker_retention_floor)/i
    );
  });

  test("indexes the two purge predicates as the purge writes them", () => {
    expect(sql).toContain("ON awcms_sync_inbox (tenant_id, received_at)");
    expect(sql).toMatch(
      /ON awcms_sync_conflicts \(tenant_id, resolved_at\)\s+WHERE status = 'resolved'/
    );
  });
});

describe("sql/991: the runtime role loses DELETE on both tables", () => {
  const sql = code(
    readFileSync("sql/991_awcms_sync_retention_app_no_delete.sql", "utf8")
  );

  test("revokes DELETE (and only DELETE) from awcms_app; the file does not claim the runtime path is closed", () => {
    expect(sql).toContain("REVOKE DELETE ON awcms_sync_inbox FROM awcms_app;");
    expect(sql).toContain(
      "REVOKE DELETE ON awcms_sync_conflicts FROM awcms_app;"
    );
    expect(sql).not.toMatch(/REVOKE\s+(ALL|SELECT|INSERT|UPDATE)/i);

    const text = readFileSync(
      "sql/991_awcms_sync_retention_app_no_delete.sql",
      "utf8"
    );

    expect(text).toContain("does NOT close");
    expect(text).toContain("sql/997");
    expect(text).toContain("sql/998");
  });

  test("the readiness matrix: the inbox is SELECT, INSERT only; conflicts keep UPDATE (guarded by sql/998)", () => {
    expect(RETIRED_TENANT_TABLE_PRIVILEGES.awcms_sync_inbox).toEqual([
      "SELECT",
      "INSERT"
    ]);
    expect(RETIRED_TENANT_TABLE_PRIVILEGES.awcms_sync_conflicts).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);
  });
});

describe("sql/997: the runtime role loses UPDATE on the inbox", () => {
  const sql = code(
    readFileSync("sql/997_awcms_sync_inbox_app_no_update.sql", "utf8")
  );

  test("revokes UPDATE (and only UPDATE) on the inbox, and nothing on the conflicts", () => {
    expect(sql).toContain("REVOKE UPDATE ON awcms_sync_inbox FROM awcms_app;");
    expect(sql).not.toMatch(/REVOKE\s+(ALL|SELECT|INSERT|DELETE)/i);
    expect(sql).not.toContain("awcms_sync_conflicts");
  });
});

describe("sql/998: the conflicts resolve guard", () => {
  const sql = code(
    readFileSync("sql/998_awcms_sync_conflicts_resolve_guard.sql", "utf8")
  );

  test("an INVOKER function with a pinned search_path, keyed on the runtime role, superuser excluded", () => {
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(sql).toContain("pg_has_role(current_user, 'awcms_app', 'USAGE')");
    expect(sql).toMatch(/r\.rolname = current_user AND r\.rolsuper/);
  });

  test("refuses a stored-resolved row and a resolution not stamped now()", () => {
    expect(sql).toContain("IF OLD.status = 'resolved' THEN");
    expect(sql).toContain(
      "IF NEW.status = 'resolved' AND NEW.resolved_at IS DISTINCT FROM now() THEN"
    );
    expect(sql).toMatch(/BEFORE UPDATE ON awcms_sync_conflicts\s+FOR EACH ROW/);
  });

  test("is pinned (body, events, attributes) and registered in the trigger set of the table", () => {
    const pin = SYNC_CONFLICTS_RESOLVE_TRIGGERS[0]!;

    expect(pin.table).toBe("awcms_sync_conflicts");
    expect(pin.events).toBe("update");
    expect(pin.body).toContain("OLD.status = 'resolved'");
    expect(pin.body).toContain("NEW.resolved_at IS DISTINCT FROM now()");
    expect(
      GUARDED_TABLE_TRIGGER_SETS.find(
        (set) => set.table === "awcms_sync_conflicts"
      )?.triggers
    ).toEqual(["awcms_sync_conflicts_resolve_guard"]);
  });

  test("the resolve endpoint writes the database clock, not the application's", () => {
    const route = stripComments(
      readFileSync("src/pages/api/v1/sync/conflicts/[id]/resolve.ts", "utf8")
    );

    expect(route).toContain("resolved_at = now()");
    expect(route).not.toMatch(/resolved_at = \$\{/);
  });
});

describe("the job's role requirement (audit L-1 of PR #1951)", () => {
  const job = stripComments(
    readFileSync("scripts/sync-retention-purge.ts", "utf8")
  );

  test("main() checks the role before it runs anything, and fails with a non-zero exit", () => {
    const main = job.slice(job.indexOf("async function main()"));

    expect(main.indexOf("assertSyncRetentionWorkerRole(sql)")).toBeGreaterThan(
      -1
    );
    expect(main.indexOf("assertSyncRetentionWorkerRole(sql)")).toBeLessThan(
      main.indexOf("runJob(")
    );
    expect(main).toContain("process.exitCode = 1");
    expect(job).toContain('"awcms_worker"');
  });

  test("the job descriptor and the README state the WORKER_DATABASE_URL requirement", () => {
    const notes = readFileSync("src/modules/sync-storage/module.ts", "utf8");

    expect(notes).toContain("REQUIRES WORKER_DATABASE_URL");
    expect(
      readFileSync("src/modules/sync-storage/README.md", "utf8")
    ).toContain("`WORKER_DATABASE_URL`");
    expect(
      readFileSync("src/modules/sync-storage/README.id.md", "utf8")
    ).toContain("`WORKER_DATABASE_URL`");
  });
});

describe("the purge", () => {
  test("the window is the migration's 90 days, the descriptors' and the constant's", () => {
    expect(SYNC_RETENTION_DAYS).toBe(90);
    expect(code(MIGRATION).match(/interval '(\d+) days'/g)).toEqual([
      "interval '90 days'",
      "interval '90 days'"
    ]);

    for (const descriptor of (syncStorageModule.dataLifecycle ?? []).filter(
      (d) =>
        d.key.startsWith("sync_storage.sync_") &&
        // The replay nonces of ADR-0200 live a day, not 90.
        d.key !== "sync_storage.sync_node_nonces"
    )) {
      expect(descriptor.retentionMinDays).toBe(SYNC_RETENTION_DAYS);
      expect(descriptor.defaultRetentionDays).toBe(SYNC_RETENTION_DAYS);
      expect(descriptor.retentionMaxDays).toBe(SYNC_RETENTION_DAYS);
    }
  });

  test("the batch limit is bounded and equals the descriptors'", () => {
    expect(SYNC_RETENTION_PURGE_BATCH_LIMIT).toBe(5000);

    for (const descriptor of (syncStorageModule.dataLifecycle ?? []).filter(
      (d) => d.key.startsWith("sync_storage.sync_")
    )) {
      expect(descriptor.batchLimit).toBe(SYNC_RETENTION_PURGE_BATCH_LIMIT);
    }
  });

  test("the conflicts DELETE names the resolved status, and so does its preview", () => {
    const conflictsDelete = PURGE.match(
      /DELETE FROM awcms_sync_conflicts[\s\S]*?RETURNING id/
    )![0];
    const conflictsPreview = PURGE.match(
      /SELECT count\(\*\)::int AS total\s+FROM awcms_sync_conflicts[\s\S]*?`/
    )![0];

    for (const statement of [conflictsDelete, conflictsPreview]) {
      expect(statement).toContain("status = 'resolved'");
      expect(statement).toContain("resolved_at < now() - make_interval");
    }
  });

  test("the inbox DELETE has NO status predicate (processed or not), and its preview agrees", () => {
    const inboxDelete = PURGE.match(
      /DELETE FROM awcms_sync_inbox[\s\S]*?RETURNING id/
    )![0];
    const inboxPreview = PURGE.match(
      /SELECT count\(\*\)::int AS total\s+FROM awcms_sync_inbox[\s\S]*?`/
    )![0];

    for (const statement of [inboxDelete, inboxPreview]) {
      expect(statement).not.toContain("status");
      expect(statement).toContain("received_at < now() - make_interval");
    }
  });

  test("asks the SHARED legal-hold guard port for the descriptor keys, with no bespoke check", () => {
    expect(PURGE).toContain("legalHoldGuard.isDescriptorHeld(");
    expect(PURGE).toContain("SYNC_INBOX_LIFECYCLE_KEY");
    expect(PURGE).toContain("SYNC_CONFLICTS_LIFECYCLE_KEY");
    expect(PURGE).not.toContain("awcms_data_lifecycle_legal_holds");
    expect(JOB).toContain("legalHoldGuardPortAdapter");
    expect(JOB).not.toContain("awcms_data_lifecycle_legal_holds");
  });

  test("the job visits every tenant: no tenant status filter (Issue #1939 is not copied)", () => {
    const jobCode = stripComments(JOB);
    const fetchAll = jobCode.match(
      /export async function fetchAllTenants[\s\S]*?\n}/
    )![0];

    expect(fetchAll).toContain("FROM awcms_tenants");
    expect(fetchAll).not.toMatch(/status/i);
    expect(jobCode).not.toContain("fetchActiveTenants");
    expect(jobCode).not.toMatch(/status\s*=\s*'active'/);
  });
});

describe("the descriptors, the ledger and the job registry agree", () => {
  // The push batches are on the generic engine instead (Issue #1397).
  const descriptors = (syncStorageModule.dataLifecycle ?? []).filter(
    (d) =>
      d.key.startsWith("sync_storage.sync_") && d.executionMode === "delegated"
  );

  test("both tables are delegated, and point at the job and at functions that exist", () => {
    expect(descriptors.map((d) => d.tableName).sort()).toEqual([
      "awcms_sync_conflicts",
      "awcms_sync_inbox"
    ]);

    for (const descriptor of descriptors) {
      expect(descriptor.executionMode).toBe("delegated");
      expect(descriptor.existingAdopter?.jobCommand).toBe(
        "bun run sync:retention:purge"
      );
      expect(descriptor.legalHold).toEqual({
        applicable: true,
        precedence: "overrides_retention"
      });

      const fn = descriptor.existingAdopter!.purgeFunctionRef.split("#")[1]!;

      expect(PURGE).toContain(`export async function ${fn}(`);
    }
  });

  test("the clocks are the owner's: received_at for the inbox, resolved_at for conflicts", () => {
    const byTable = new Map(descriptors.map((d) => [d.tableName, d]));

    expect(byTable.get("awcms_sync_inbox")!.cursorColumn).toBe("received_at");
    expect(byTable.get("awcms_sync_conflicts")!.cursorColumn).toBe(
      "resolved_at"
    );
  });

  test("both tables left the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain("awcms_sync_inbox");
    expect(TABLES_PREDATING_THE_RULE).not.toContain("awcms_sync_conflicts");
  });

  test("the job is registered, review-before-first-run, off :00/:10/:30", () => {
    const job = (syncStorageModule.jobs ?? []).find(
      (j) => j.command === "bun run sync:retention:purge"
    );

    expect(job).toBeDefined();

    const schedule = job!.schedule as
      { mode: string; expression?: string; backlog?: string } | undefined;

    expect(schedule?.mode).toBe("cron");
    expect(schedule?.backlog).toBe("review-before-first-run");
    expect([0, 10, 30]).not.toContain(
      Number(schedule?.expression?.split(" ")[0])
    );

    const crontab = readFileSync("ops/awcms-jobs.crontab", "utf8");

    expect(crontab).toMatch(/^# 47 3 \* \* \* .*sync:retention:purge/m);
    expect(crontab).not.toMatch(/^47 3 \* \* \* .*sync:retention:purge/m);
  });
});

describe("security:readiness pins", () => {
  test("the worker holds DELETE and column-only SELECT on both tables, and nothing else", () => {
    expect(WORKER_ROLE_GRANTS.awcms_sync_inbox).toEqual(["DELETE"]);
    expect(WORKER_ROLE_GRANTS.awcms_sync_conflicts).toEqual(["DELETE"]);
    expect(WORKER_COLUMN_GRANTS.awcms_sync_inbox).toEqual({
      SELECT: ["id", "tenant_id", "received_at"]
    });
    expect(WORKER_COLUMN_GRANTS.awcms_sync_conflicts).toEqual({
      SELECT: ["id", "tenant_id", "status", "resolved_at"]
    });
  });

  test("the two floors are pinned to their exact canonical expressions", () => {
    const byPolicy = new Map(
      SYNC_RETENTION_FLOOR_POLICIES.map((pin) => [pin.policy, pin])
    );

    expect(
      byPolicy.get("awcms_sync_inbox_worker_retention_floor")!.expression
    ).toBe("(received_at < (now() - '90 days'::interval))");
    expect(
      byPolicy.get("awcms_sync_conflicts_worker_retention_floor")!.expression
    ).toBe(
      "((status = 'resolved'::text) AND (resolved_at < (now() - '90 days'::interval)))"
    );

    for (const pin of SYNC_RETENTION_FLOOR_POLICIES) {
      expect(pin.role).toBe("awcms_worker");
      expect(pin.command).toBe("d");
    }
  });
});
