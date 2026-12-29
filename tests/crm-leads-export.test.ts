/**
 * The lead CSV export (Issue #1675, ADR-0153 section 4 and L9).
 *
 * Pure: no database. The behavioural half (the real handler, a real chokepoint,
 * a confined caller, the cap) is `tests/integration/crm-leads-export*.test.ts`.
 *
 * Each assertion names the mutation it answers:
 *   - write a cell without `csvCellForWrite`          -> the formula tests fail;
 *   - add a column (the display name, a note...)       -> the column test fails;
 *   - widen the cover to one key's                     -> the intersection test fails;
 *   - authorise the route by `leads.read`              -> the route test fails;
 *   - drop the migration or the descriptor entry       -> the seed tests fail.
 */
import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import {
  EXPORT_RATE_LIMIT,
  exportRateLimit
} from "../src/modules/crm-leads/application/export-rate-limit";
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import type { LeadExportRow } from "../src/modules/crm-leads/application/lead-directory";
import {
  LEAD_EXPORT_COLUMNS,
  LEAD_EXPORT_MAX_ROWS,
  leadExportCsv
} from "../src/modules/crm-leads/application/lead-export";
import { intersectCoveredPipelineIds } from "../src/modules/crm-leads/application/lead-scope";
import { CRM_LEADS_GUARDS } from "../src/modules/crm-leads/domain/crm-leads-constants";
import { validateExportLeadsQuery } from "../src/modules/crm-leads/domain/crm-leads-validation";
import { crmLeadsModule } from "../src/modules/crm-leads/module";
import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";

const UUID = "11111111-1111-4111-8111-111111111111";

const row = (patch: Partial<LeadExportRow> = {}): LeadExportRow => ({
  id: UUID,
  pipelineId: UUID,
  pipelineName: "Sales",
  stageKey: "new",
  stageCategory: "new",
  status: "open",
  ownerTenantUserId: null,
  firstSourceKind: "manual",
  createdAt: "2026-12-16T01:02:03.000Z",
  updatedAt: "2026-12-16T01:02:03.000Z",
  contactPoints: [],
  ...patch
});

const lines = (csv: string) => csv.split("\r\n").filter((l) => l !== "");

describe("the export file", () => {
  test("a fixed, closed column set: no name, note, extension or decrypted value", () => {
    expect(LEAD_EXPORT_COLUMNS).toEqual([
      "id",
      "pipeline_id",
      "pipeline_name",
      "stage_key",
      "stage_category",
      "status",
      "owner_tenant_user_id",
      "first_source_kind",
      "created_at",
      "updated_at",
      "contact_points"
    ]);
    expect(lines(leadExportCsv([]))).toEqual([LEAD_EXPORT_COLUMNS.join(",")]);
    expect(leadExportCsv([row()]).includes("display")).toBe(false);
  });

  test("the cap is 5,000 rows", () => {
    expect(LEAD_EXPORT_MAX_ROWS).toBe(5000);
  });

  test("one row per lead, CRLF line ends, masked contact points as kind:mask", () => {
    const csv = leadExportCsv([
      row({
        contactPoints: [
          { kind: "email", masked: "a***@example.com" },
          { kind: "phone", masked: "+62***789" }
        ]
      })
    ]);
    const [header, data] = lines(csv);

    expect(csv.endsWith("\r\n")).toBe(true);
    expect(header).toBe(LEAD_EXPORT_COLUMNS.join(","));
    expect(data).toBe(
      `${UUID},${UUID},Sales,new,new,open,,manual,2026-12-16T01:02:03.000Z,2026-12-16T01:02:03.000Z,email:a***@example.com;phone:+62***789`
    );
  });

  test.each([
    ['=HYPERLINK("http://evil","x")'],
    ["+1+1"],
    ["-2+3"],
    ["@SUM(A1)"],
    ["\tcmd"],
    ["\rcmd"],
    ["  =1+1"],
    ["＝1+1"]
  ])("a cell that starts like a formula is neutralised: %j", (hostile) => {
    const csv = leadExportCsv([row({ pipelineName: hostile })]);
    const data = csv.slice(csv.indexOf("\r\n") + 2);
    // The neutralised cell is the pipeline name: the third cell of the row.
    const cell = data.slice(`${UUID},${UUID},`.length);

    // A single quote is written in front of the text; RFC 4180 quoting may
    // wrap the whole cell, so look at the first non-quote-wrapper character.
    expect(cell.replace(/^"/, "").startsWith("'")).toBe(true);
    expect(cell.replace(/^"/, "")).not.toMatch(/^[=+\-@\t\r]/);
  });

  test("every column is neutralised, not only the free-looking ones", () => {
    const csv = leadExportCsv([
      row({
        id: "=1",
        pipelineId: "+1",
        stageKey: "-1",
        stageCategory: "@new" as never,
        status: "=open" as never,
        ownerTenantUserId: "+x",
        firstSourceKind: "-y" as never,
        createdAt: "@t",
        updatedAt: "=u",
        contactPoints: []
      })
    ]);
    const data = lines(csv)[1]!;

    for (const cell of data.split(",")) {
      expect(cell).not.toMatch(/^[=+\-@]/);
    }
    expect(data.split(",").filter((c) => c.startsWith("'"))).toHaveLength(9);
  });

  test("a delimiter, a quote and a line break in a value are quoted, never split into cells", () => {
    const csv = leadExportCsv([row({ pipelineName: 'A, "B"\nC' })]);

    expect(csv).toContain(`"A, ""B""\nC"`);
  });
});

describe("the cover of the export", () => {
  test("it is the intersection of the covers of leads.export and leads.read", () => {
    expect(intersectCoveredPipelineIds(null, null)).toBeNull();
    expect(intersectCoveredPipelineIds(null, ["a", "b"])).toEqual(["a", "b"]);
    expect(intersectCoveredPipelineIds(["a", "b"], null)).toEqual(["a", "b"]);
    expect(intersectCoveredPipelineIds(["a", "b"], ["b", "c"])).toEqual(["b"]);
    expect(intersectCoveredPipelineIds(["a"], ["b"])).toEqual([]);
    expect(intersectCoveredPipelineIds([], null)).toEqual([]);
    expect(intersectCoveredPipelineIds(null, [])).toEqual([]);
  });
});

describe("the query", () => {
  const parse = (query: string) =>
    validateExportLeadsQuery(new URLSearchParams(query));

  test("accepts the list's filters", () => {
    const result = parse(
      `pipelineId=${UUID}&stageCategory=working&unassigned=true&sourceKind=import`
    );

    expect(result.valid).toBe(true);
  });

  test.each([
    ["includeDeleted=true"],
    ["limit=10"],
    ["cursor=abc"],
    ["bogus=1"],
    ["stageCategory=nope"],
    ["pipelineId=not-a-uuid"],
    [`unassigned=true&ownerTenantUserId=${UUID}`]
  ])("rejects %s instead of ignoring it", (query) => {
    expect(parse(query).valid).toBe(false);
  });
});

describe("the request budget", () => {
  test("it is a small per-minute budget", () => {
    expect(EXPORT_RATE_LIMIT).toEqual({ maxAttempts: 5, windowMs: 60_000 });
  });

  test("the sixth request of one person is a 429, another person's is not", async () => {
    resetRateLimitForTests();

    for (let i = 0; i < EXPORT_RATE_LIMIT.maxAttempts; i += 1) {
      expect(await exportRateLimit("tenant-a", "user-a")).toBeNull();
    }

    const refused = await exportRateLimit("tenant-a", "user-a");

    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await exportRateLimit("tenant-a", "user-b")).toBeNull();
    expect(await exportRateLimit("tenant-b", "user-a")).toBeNull();

    resetRateLimitForTests();
  });
});

describe("the permission", () => {
  const route = stripComments(
    readFileSync("src/pages/api/v1/crm-leads/leads/export.ts", "utf8")
  );

  test("it is declared and high-risk", () => {
    expect(
      (crmLeadsModule.permissions ?? []).some(
        (p) => p.activityCode === "leads" && p.action === "export"
      )
    ).toBe(true);
    expect(isHighRiskAction("export")).toBe(true);
    expect(CRM_LEADS_GUARDS.exportLeads).toEqual({
      moduleKey: "crm_leads",
      activityCode: "leads",
      action: "export"
    });
  });

  test("it is seeded by migration 952 and granted to no role", () => {
    const sql = readFileSync(
      "sql/952_awcms_crm_leads_export_permission.sql",
      "utf8"
    );

    expect(sql).toContain("INSERT INTO awcms_permissions");
    expect(sql).toContain("'crm_leads', 'leads', 'export'");
    expect(sql).not.toContain("awcms_role_permissions");
  });

  test("the route is authorised by the export key, also reads, and narrows by both covers", () => {
    expect(route).toContain("authorize: CRM_LEADS_GUARDS.exportLeads");
    expect(route).toContain("CRM_LEADS_GUARDS.readLeads");
    expect(route).toMatch(
      /coveredPipelineIds\(\s*scopeActor,\s*CRM_LEADS_GUARDS\.exportLeads/
    );
    expect(route).toMatch(
      /coveredPipelineIds\(\s*scopeActor,\s*CRM_LEADS_GUARDS\.readLeads/
    );
    expect(route).toContain("mutationRefusal(context.auth)");
  });

  test("the export never selects or writes a display name, a note or a ciphertext", () => {
    const writer = stripComments(
      readFileSync("src/modules/crm-leads/application/lead-export.ts", "utf8")
    );
    const directory = readFileSync(
      "src/modules/crm-leads/application/lead-directory.ts",
      "utf8"
    );
    const start = directory.indexOf("export async function listLeadsForExport");
    const end = directory.indexOf("export type StageCountsFilter");
    const query = directory.slice(start, end);

    expect(query).not.toMatch(/display_name|value_ciphertext|value_hash|note/i);
    expect(writer).not.toMatch(/displayName|decrypt/i);
  });
});
