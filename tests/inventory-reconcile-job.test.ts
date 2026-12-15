/**
 * Structural guards for the sliced stock-ledger reconciliation (Issue #2098,
 * ADR-0126). The behavior is proven against a real database in
 * `tests/integration/inventory-reconcile-job.integration.test.ts`; this file
 * pins the properties a database test cannot see because they live in the SHAPE
 * of the files: what the migration grants and refuses, that the job is wired
 * into the registries an operator reads, and the one planner-critical detail of
 * the per-location statement.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { JOB_WORK_CLASS_REGISTRY } from "../src/lib/database/work-class-registry";
import { inventoryModule } from "../src/modules/inventory/module";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

const MIGRATION = read("sql/950_awcms_inventory_reconciliation_verdicts.sql");
/** The migration without its comments, so a sentence cannot satisfy a pattern. */
const MIGRATION_CODE = MIGRATION.replace(/^--.*$/gm, "");

describe("sql/950 — the verdict table and its two definer functions", () => {
  test("the verdict table is tenant-isolated, FORCE RLS, and the request role cannot write it", () => {
    expect(MIGRATION_CODE).toContain(
      "ALTER TABLE awcms_inventory_reconciliation_verdicts FORCE ROW LEVEL SECURITY"
    );
    expect(MIGRATION_CODE).toMatch(
      /REVOKE INSERT, UPDATE, DELETE, TRUNCATE\s+ON awcms_inventory_reconciliation_verdicts FROM awcms_app/
    );
    // One row per (tenant, location): the ceiling is the number of locations.
    expect(MIGRATION_CODE).toMatch(/PRIMARY KEY \(tenant_id, location_id\)/);
  });

  test("the owner role is NOLOGIN, NOBYPASSRLS and holds only column-scoped reads of the ledger", () => {
    expect(MIGRATION_CODE).toMatch(
      /CREATE ROLE awcms_inventory_reconciler\s+NOLOGIN NOSUPERUSER NOBYPASSRLS/
    );

    const ledgerGrant = MIGRATION_CODE.match(
      /GRANT SELECT \(([^)]+)\)\s+ON awcms_inventory_movements TO awcms_inventory_reconciler/
    );

    expect(ledgerGrant).not.toBeNull();
    // Exactly the five columns the proof reads: no unit, actor, note or type.
    expect(
      ledgerGrant![1]!
        .split(",")
        .map((c) => c.trim())
        .sort()
    ).toEqual(
      [
        "item_ref",
        "item_type",
        "location_id",
        "quantity_delta",
        "tenant_id"
      ].sort()
    );
  });

  test("the ledger is never altered, written or granted to the worker", () => {
    // Append-only stays append-only: no DDL, trigger, index or write privilege
    // on the movements table, and no privilege of any kind to the worker.
    expect(MIGRATION_CODE).not.toMatch(/ALTER TABLE awcms_inventory_movements/);
    expect(MIGRATION_CODE).not.toMatch(/ON awcms_inventory_movements\s+FOR/);
    expect(MIGRATION_CODE).not.toMatch(
      /GRANT[^;]*(INSERT|UPDATE|DELETE|TRUNCATE)[^;]*ON awcms_inventory_movements/
    );
    expect(MIGRATION_CODE).not.toMatch(
      /GRANT[^;]*ON awcms_inventory_[a-z_]+ TO awcms_worker/
    );
    expect(MIGRATION_CODE).not.toMatch(/CREATE (UNIQUE )?INDEX/);
  });

  test("both functions are SECURITY DEFINER with a pinned search_path, owned by the narrow role, executable by the worker alone", () => {
    for (const signature of [
      "awcms_inventory_reconcile_pick_location(uuid, uuid[])",
      "awcms_inventory_reconcile_location(uuid, uuid, boolean)"
    ]) {
      const name = signature.slice(0, signature.indexOf("("));
      const definition = MIGRATION_CODE.slice(
        MIGRATION_CODE.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`)
      );
      const header = definition.slice(0, definition.indexOf("AS $function$"));

      expect(header).toContain("SECURITY DEFINER");
      expect(header).toContain("SET search_path = public, pg_temp");
      expect(MIGRATION_CODE).toContain(
        `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`
      );
      expect(MIGRATION_CODE).toContain(
        `GRANT EXECUTE ON FUNCTION ${signature}\n  TO awcms_worker`
      );
      expect(MIGRATION_CODE).toContain(
        `ALTER FUNCTION ${signature}\n  OWNER TO awcms_inventory_reconciler`
      );
      // Refuses a tenant that is not the session's own.
      expect(definition).toContain(
        "p_tenant_id IS DISTINCT FROM v_context::uuid"
      );
    }
  });

  test("the proof function takes no value it writes: every stored figure is computed inside it", () => {
    const body = MIGRATION_CODE.slice(
      MIGRATION_CODE.indexOf(
        "CREATE OR REPLACE FUNCTION awcms_inventory_reconcile_location("
      )
    );
    const signature = body.slice(0, body.indexOf(")\nRETURNS"));

    // Three arguments: tenant, location, and whether to keep the answer.
    expect(signature).toContain("p_tenant_id uuid");
    expect(signature).toContain("p_location_id uuid");
    expect(signature).toContain("p_record boolean");
    expect(signature.match(/\bp_[a-z_]+\b/g)).toHaveLength(3);
  });
});

describe("sql/950 — what the proof function may hand back, and what it may overwrite", () => {
  const proof = MIGRATION_CODE.slice(
    MIGRATION_CODE.indexOf(
      "CREATE OR REPLACE FUNCTION awcms_inventory_reconcile_location("
    )
  );

  test("it RETURNS scalar counts, a flag and clocks only: no key, no reference, no amount", () => {
    const returns = proof.slice(
      proof.indexOf("RETURNS TABLE ("),
      proof.indexOf("LANGUAGE plpgsql")
    );

    expect(returns).not.toMatch(/jsonb|text|numeric/i);
    expect(returns).not.toContain("drift_keys");
    expect(returns.match(/\br_[a-z_]+/g)).toHaveLength(8);
  });

  test("the upsert never replaces a newer verdict and is stamped with the call's start time", () => {
    expect(proof).toContain("WHERE v.checked_at <= EXCLUDED.checked_at");
    expect(proof).toMatch(/v_started\)\s+ON CONFLICT/);
    expect(proof).toContain("v_started timestamptz := clock_timestamp()");
  });

  test("the header says the tenant argument is not a tenant boundary", () => {
    expect(MIGRATION).toMatch(/NOT a tenant boundary/);
  });

  test("the owner role's grants on the verdict table are column-scoped", () => {
    expect(MIGRATION_CODE).not.toMatch(
      /GRANT [^;(]*\bON awcms_inventory_reconciliation_verdicts TO awcms_inventory_reconciler/
    );
  });
});

describe("the job is wired where an operator and the gates look", () => {
  test("it is a declared, scheduled, ACTIVE module job", () => {
    const job = inventoryModule.jobs?.find(
      (candidate) =>
        candidate.command === "bun run inventory:balances:reconcile"
    );

    expect(job).toBeDefined();
    expect(job!.recommendedSchedule?.trim()).toBeTruthy();
    // Read-only against the ledger, so the first tick costs what any tick
    // costs: ACTIVE, not "review-before-first-run".
    expect(job!.schedule).toMatchObject({ mode: "cron", backlog: "bounded" });
    expect(job!.safeInOfflineLan).toBe(true);
  });

  test("the package script, the work class and the crontab all name it", () => {
    const scripts = (
      JSON.parse(read("package.json")) as { scripts: Record<string, string> }
    ).scripts;

    expect(scripts["inventory:balances:reconcile"]).toBe(
      "bun scripts/inventory-balances-reconcile.ts"
    );
    expect(
      JOB_WORK_CLASS_REGISTRY["scripts/inventory-balances-reconcile.ts"]
        ?.workClass
    ).toBe("maintenance");
    expect(read("ops/awcms-jobs.crontab")).toMatch(
      /^\d+ \d+ \* \* \* AWCMS_JOB_INTERVAL_SECONDS=\d+ .*inventory:balances:reconcile/m
    );
  });
});

describe("the per-location statement keeps the planner on the index-only path", () => {
  test("the location is pinned by equality, never `$1 IS NULL OR location_id = $1`", () => {
    const source = read(
      "src/modules/inventory/application/inventory-balance-directory.ts"
    );
    const start = source.indexOf("async function findLocationDrift(");
    const body = source.slice(start, source.indexOf("\n}\n", start));

    // The `OR` form is what made a parameterized plan unable to pick the
    // covering index (research note, section 5); equality is what the 29 ms
    // plan was measured with.
    expect(body).toContain("location_id = ${locationId}");
    expect(body).not.toMatch(/IS NULL OR location_id/);
  });
});
