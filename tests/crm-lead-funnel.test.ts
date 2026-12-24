/**
 * The lead funnel reporting projection, the parts that need no database
 * (Issue #1681, ADR-0153 test T-R1, ADR-0194): the query validation, the
 * definition version constant, and the static facts that keep the migration, the
 * module descriptor and the route in step. The behaviour against PostgreSQL is
 * in `tests/integration/crm-leads-funnel-*.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  CRM_LEAD_FUNNEL_DEFINITION_VERSION,
  FUNNEL_MAX_WINDOW_DAYS,
  validateFunnelQuery
} from "../src/modules/crm-leads/domain/crm-lead-funnel";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const NOW = new Date("2026-12-16T10:00:00Z");
const query = (text: string) =>
  validateFunnelQuery(new URLSearchParams(text), NOW);

describe("validateFunnelQuery", () => {
  test("the default window is the 30 days ending tomorrow (UTC), so a zone ahead of UTC still sees its today", () => {
    const result = query("");

    expect(result).toEqual({
      valid: true,
      value: { from: "2026-11-18", to: "2026-12-17", pipelineId: null }
    });
  });

  test("a named window is taken as calendar days, inclusive, and a pipeline id is lower-cased", () => {
    const result = query(
      "from=2026-12-01&to=2026-12-16&pipelineId=0A0A0A0A-0A0A-4A0A-8A0A-0A0A0A0A0A0A"
    );

    expect(result).toEqual({
      valid: true,
      value: {
        from: "2026-12-01",
        to: "2026-12-16",
        pipelineId: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
      }
    });
  });

  test("a window of exactly the maximum is accepted and one day more is refused", () => {
    expect(FUNNEL_MAX_WINDOW_DAYS).toBe(92);
    expect(query("from=2026-09-16&to=2026-12-16").valid).toBe(true);
    expect(query("from=2026-09-15&to=2026-12-16").valid).toBe(false);
  });

  test.each([
    ["an impossible date", "from=2026-02-31"],
    ["the year 0", "from=0000-01-01&to=0000-01-02"],
    ["a date in another shape", "from=16-12-2026"],
    ["a window that ends before it starts", "from=2026-12-16&to=2026-12-15"],
    ["a pipeline that is not a uuid", "pipelineId=1"],
    ["an unknown parameter", "limit=10"]
  ])("%s is refused", (_name, text) => {
    expect(query(text).valid).toBe(false);
  });
});

describe("the definition version", () => {
  test("is a positive integer the database accepts", () => {
    expect(Number.isInteger(CRM_LEAD_FUNNEL_DEFINITION_VERSION)).toBe(true);
    expect(CRM_LEAD_FUNNEL_DEFINITION_VERSION).toBeGreaterThanOrEqual(1);
    expect(CRM_LEAD_FUNNEL_DEFINITION_VERSION).toBeLessThanOrEqual(32767);
  });
});

describe("the migration, the descriptor and the route agree", () => {
  const migration = readFileSync(
    "sql/953_awcms_crm_lead_funnel_projection.sql",
    "utf8"
  );

  test("reports.read is seeded by the migration and declared by the module", () => {
    expect(migration).toContain("('crm_leads', 'reports', 'read',");
    expect(
      (crmLeadsModule.permissions ?? []).some(
        (p) => p.activityCode === "reports" && p.action === "read"
      )
    ).toBe(true);
  });

  test("both projection tables are tenant-isolated with FORCE row level security and are not writable by the request role", () => {
    for (const table of [
      "awcms_crm_lead_funnel_daily",
      "awcms_crm_lead_funnel_state"
    ]) {
      expect(migration).toContain(
        `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`
      );
      expect(migration).toContain(
        `REVOKE INSERT, UPDATE, DELETE ON ${table} FROM awcms_app;`
      );
    }
  });

  test("the refresh function is a pinned definer function: a tenant guard, a lock, a search_path, EXECUTE for the worker only", () => {
    expect(migration).toContain("SECURITY DEFINER");
    expect(migration).toContain("SET search_path = public, pg_temp");
    expect(migration).toContain("pg_advisory_xact_lock");
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION awcms_crm_lead_funnel_refresh(uuid, integer, boolean) FROM PUBLIC;"
    );
    expect(migration).toContain("TO awcms_worker;");
    expect(migration).not.toMatch(
      /GRANT[^;]*awcms_crm_lead_funnel_daily[^;]*awcms_worker/
    );
  });

  test("the module declares the refresh job and no lead data is read or written by it", () => {
    const job = (crmLeadsModule.jobs ?? []).find(
      (j) => j.command === "bun run crm-leads:funnel:refresh"
    );

    expect(job?.schedule).toMatchObject({ mode: "cron", backlog: "bounded" });
    // The column grants never include the lead id, a reason or an actor.
    expect(migration).not.toMatch(/GRANT SELECT \([^)]*(lead_id|reason|actor)/);
  });

  test("the route reads the projection only through scopedFunnelReport", () => {
    const route = readFileSync(
      "src/pages/api/v1/crm-leads/reports/funnel.ts",
      "utf8"
    );

    expect(route).toContain("scopedFunnelReport(");
    expect(route).not.toContain("readLeadFunnel");
  });
});
