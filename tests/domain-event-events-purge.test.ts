/**
 * Retention for the domain-event outbox (Issue #1694, owner decision of 10
 * December 2026). Pure: registry, source text, `sql/` and the crontab; no
 * database. The behaviour against a real PostgreSQL, as the real roles, is
 * `tests/integration/domain-events-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";
import { purgeEventsForAllTenants } from "../scripts/domain-event-events-purge";
import { WORKER_ROLE_GRANTS } from "../scripts/security-readiness";
import {
  DELIVERY_DEFAULT_RETENTION_DAYS,
  DELIVERY_MIN_RETENTION_DAYS,
  resolveDeliveryRetentionCutoff
} from "../src/modules/domain-event-runtime/application/delivery-retention-purge";
import {
  EVENT_DEFAULT_RETENTION_DAYS,
  EVENT_RETENTION_FLOOR_DAYS,
  resolveEventRetentionCutoff
} from "../src/modules/domain-event-runtime/application/event-retention-purge";
import {
  DOMAIN_EVENTS_LIFECYCLE_KEY,
  domainEventRuntimeModule
} from "../src/modules/domain-event-runtime/module";

const PURGE =
  "src/modules/domain-event-runtime/application/event-retention-purge.ts";
const JOB = "scripts/domain-event-events-purge.ts";
const DELIVERY_JOB = "scripts/domain-event-deliveries-purge.ts";
const MIGRATION = "sql/993_awcms_domain_events_retention_floor.sql";

function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*)/.test(line))
    .join("\n");
}

describe("the floor is one number, in code and in the database", () => {
  test("EVENT_RETENTION_FLOOR_DAYS equals the 120 days in the policy and the trigger", () => {
    const sql = readFileSync(MIGRATION, "utf8");

    expect(EVENT_RETENTION_FLOOR_DAYS).toBe(120);
    expect(sql.match(/interval '120 days'/g)?.length).toBe(2);
    expect(sql).not.toMatch(/interval '(?!120 days)\d+ days'/);
  });

  test("the floor equals one delivery-retention window, and the delivery window cannot be shortened below 90 days", () => {
    expect(EVENT_RETENTION_FLOOR_DAYS).toBe(DELIVERY_DEFAULT_RETENTION_DAYS);
    expect(DELIVERY_MIN_RETENTION_DAYS).toBe(90);
  });

  test("the delivery cutoff is clamped to 90 days inside resolveDeliveryRetentionCutoff, so no caller can under-clamp it", () => {
    const now = new Date("2026-12-10T00:00:00Z");
    const ninety = now.getTime() - 90 * 24 * 60 * 60 * 1000;

    for (const asked of [-5, 0, 1, 7, 89]) {
      expect(resolveDeliveryRetentionCutoff(now, asked).getTime()).toBe(ninety);
    }

    expect(resolveDeliveryRetentionCutoff(now, 90).getTime()).toBe(ninety);
    expect(resolveDeliveryRetentionCutoff(now, 120).getTime()).toBe(
      now.getTime() - 120 * 24 * 60 * 60 * 1000
    );
  });

  test("a window below the floor is clamped up, never down", () => {
    const now = new Date("2026-12-10T00:00:00Z");
    const floor = resolveEventRetentionCutoff(now, 1).getTime();

    expect(floor).toBe(
      now.getTime() - EVENT_RETENTION_FLOOR_DAYS * 24 * 60 * 60 * 1000
    );
    expect(resolveEventRetentionCutoff(now, 365).getTime()).toBeLessThan(floor);
    expect(EVENT_DEFAULT_RETENTION_DAYS).toBe(EVENT_RETENTION_FLOOR_DAYS);
  });
});

describe("the DELETE and its preview", () => {
  const source = readFileSync(PURGE, "utf8");
  const body = code(source);

  test("the delete is one statement with the delivery check inside it", () => {
    expect(body).toContain("DELETE FROM awcms_domain_events");
    expect(body).toContain("FROM awcms_domain_event_deliveries d");
    expect(body).toContain("d.event_id = e.id");
    expect(body).toContain("d.tenant_id = e.tenant_id");
  });

  test("no delivery status appears in the code: the delivery purge owns that rule", () => {
    for (const status of ["'dead_letter'", "'pending'", "'delivered'"]) {
      expect(body).not.toContain(status);
    }
  });

  test("the legal hold is read before anything is deleted, through the shared port, with the registered key", () => {
    expect(body.indexOf("isDescriptorHeld(")).toBeLessThan(
      body.indexOf("DELETE FROM awcms_domain_events")
    );
    expect(body).toContain("DOMAIN_EVENTS_LIFECYCLE_KEY");
    expect(DOMAIN_EVENTS_LIFECYCLE_KEY).toBe("domain_event_runtime.events");
  });

  test("there is no tenant-status filter on the tenants the purge and its jobs visit", () => {
    // `n.status = 'active'` in the purge is the SYNC NODE's status; the tenant
    // list is the thing that must not be filtered (a suspended tenant's events
    // age too, and the delivery purge must not pin them either).
    for (const file of [PURGE, JOB, DELIVERY_JOB]) {
      expect(code(readFileSync(file, "utf8")), file).not.toMatch(
        /FROM awcms_tenants[\s\S]{0,60}status/
      );
    }
    // Every tenant, in a fixed order, in both jobs.
    for (const file of [JOB, DELIVERY_JOB]) {
      expect(code(readFileSync(file, "utf8")), file).toMatch(
        /FROM awcms_tenants ORDER BY id\s*`/
      );
    }
  });

  test("the preview repeats every predicate of the delete", () => {
    // A preview that can disagree with the delete is worse than no preview.
    const predicates = [
      "e.recorded_at < ${cutoff}",
      "d.tenant_id = e.tenant_id",
      "d.event_id = e.id",
      'e.event_type = ANY(${tx.array(replicable, "text")})',
      "n.status = 'active'",
      "n.last_pull_sequence < e.event_sequence"
    ];
    const [deleteStatement, previewStatement] = body
      .split("export async function previewSettledDomainEvents")
      .map((part) => part);

    for (const predicate of predicates) {
      expect(deleteStatement, predicate).toContain(predicate);
      expect(previewStatement, predicate).toContain(predicate);
    }
  });
});

describe("the migration and the readiness map", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  test("awcms_worker gets DELETE and nothing else; awcms_app gets nothing", () => {
    expect(sql).toContain(
      "GRANT DELETE ON awcms_domain_events TO awcms_worker;"
    );
    expect(sql).not.toMatch(/GRANT[^;]*(UPDATE|TRUNCATE)/i);
    expect(sql).not.toMatch(
      /awcms_app/i.test(sql) ? /GRANT[^;]*awcms_app/ : /$^/
    );
    // INSERT is column-only since sql/1540 (WORKER_COLUMN_GRANTS).
    expect([...WORKER_ROLE_GRANTS.awcms_domain_events!].sort()).toEqual([
      "DELETE",
      "SELECT"
    ]);
  });

  test("the policy is RESTRICTIVE, for DELETE, to the worker only; the trigger function pins its search_path", () => {
    expect(sql).toMatch(
      /CREATE POLICY awcms_domain_events_worker_retention_floor\s+ON awcms_domain_events\s+AS RESTRICTIVE\s+FOR DELETE\s+TO awcms_worker/
    );
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toMatch(/BEFORE DELETE ON awcms_domain_events/);
  });
});

describe("the descriptor, the ledger and the job", () => {
  const descriptor = (domainEventRuntimeModule.dataLifecycle ?? []).find(
    (d) => d.tableName === "awcms_domain_events"
  );

  test("awcms_domain_events is described, delegated, legal-hold aware, and off the ledger", () => {
    expect(descriptor).toBeDefined();
    expect(descriptor!.key).toBe(DOMAIN_EVENTS_LIFECYCLE_KEY);
    expect(descriptor!.executionMode).toBe("delegated");
    expect(descriptor!.cursorColumn).toBe("recorded_at");
    expect(descriptor!.legalHold.applicable).toBe(true);
    expect(descriptor!.retentionMinDays).toBe(EVENT_RETENTION_FLOOR_DAYS);
    expect(descriptor!.defaultRetentionDays).toBe(EVENT_DEFAULT_RETENTION_DAYS);
    expect(TABLES_PREDATING_THE_RULE).not.toContain("awcms_domain_events");
  });

  test("the adopter names a job that exists in package.json, the module and the crontab, after the delivery purge", () => {
    const command = descriptor!.existingAdopter!.jobCommand!;
    const packageScripts = JSON.parse(readFileSync("package.json", "utf8"))
      .scripts as Record<string, string>;
    const jobs = domainEventRuntimeModule.jobs ?? [];
    const events = jobs.find((job) => job.command === command);
    const deliveries = jobs.find(
      (job) => job.command === "bun run domain-events:deliveries:purge"
    );

    expect(packageScripts["domain-events:events:purge"]).toBe(
      "bun scripts/domain-event-events-purge.ts"
    );
    expect(events).toBeDefined();
    expect(deliveries).toBeDefined();

    const expressionOf = (job: NonNullable<typeof events>): string => {
      const schedule = job.schedule;

      if (!schedule || schedule.mode !== "cron") {
        throw new Error("not a cron job");
      }

      return schedule.expression;
    };
    const minute = (expression: string) => {
      const [m, h] = expression.split(" ");

      return Number(h) * 60 + Number(m);
    };

    expect(minute(expressionOf(events!))).toBeGreaterThan(
      minute(expressionOf(deliveries!))
    );
    // Issue #1733: never on :00, :10 or :30.
    expect([0, 10, 30]).not.toContain(
      Number(expressionOf(events!).split(" ")[0])
    );
    expect(readFileSync("ops/awcms-jobs.crontab", "utf8")).toContain(
      "domain-events:events:purge"
    );
  });
});

describe("a run over every tenant", () => {
  function fakeClient(ids: string[]): Bun.SQL {
    return (async () => ids.map((id) => ({ id }))) as unknown as Bun.SQL;
  }

  test("a failing tenant is counted and the run still visits the rest", async () => {
    const seen: string[] = [];
    const original = console.error;
    const exitCode = process.exitCode;

    console.error = () => {};

    try {
      const totals = await purgeEventsForAllTenants(
        fakeClient(["t1", "t2", "t3"]),
        "corr",
        {
          purge: async (_sql, tenantId) => {
            seen.push(tenantId);

            if (tenantId === "t2") throw new Error("boom");

            return { purgedRows: 0, held: false };
          }
        }
      );

      expect(totals).toEqual({
        tenants: 3,
        rows: 0,
        heldTenants: 0,
        failedTenants: 1
      });
      expect(seen).toEqual(["t1", "t2", "t3"]);
      // The scheduler must see a failed run.
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = original;
      process.exitCode = exitCode ?? 0;
    }
  });

  test("a held tenant stops its own passes only, and the dry run never calls the purge", async () => {
    let purges = 0;
    const totals = await purgeEventsForAllTenants(
      fakeClient(["t1", "t2"]),
      "corr",
      {
        purge: async (_sql, tenantId) => {
          purges += 1;

          return { purgedRows: 0, held: tenantId === "t1" };
        }
      }
    );

    expect(totals.heldTenants).toBe(1);
    expect(purges).toBe(2);

    purges = 0;

    const dry = await purgeEventsForAllTenants(fakeClient(["t1", "t2"]), "c", {
      dryRun: true,
      purge: async () => {
        purges += 1;

        return { purgedRows: 0, held: false };
      },
      preview: async () => 4
    });

    expect(dry.rows).toBe(8);
    expect(purges).toBe(0);
  });
});
