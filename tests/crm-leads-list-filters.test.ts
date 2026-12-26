/**
 * The lead list filters and the per-stage counts (Issue #1673): the pure parts
 * and the contract. The behaviour against a database is
 * `tests/integration/crm-leads-list-filters*.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { SOURCE_KINDS } from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  validateListLeadsQuery,
  validateStageCountsQuery
} from "../src/modules/crm-leads/domain/crm-leads-validation";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const params = (query: string) => new URLSearchParams(query);
const OWNER = "11111111-1111-4111-8111-111111111111";

describe("validateListLeadsQuery: the new filters", () => {
  test("defaults: nobody-owned and first-source filters are off", () => {
    expect(validateListLeadsQuery(params(""))).toMatchObject({
      valid: true,
      value: { unassigned: false, sourceKind: null, ownerTenantUserId: null }
    });
  });

  test("unassigned and sourceKind are read", () => {
    expect(
      validateListLeadsQuery(params("unassigned=true&sourceKind=api"))
    ).toMatchObject({
      valid: true,
      value: { unassigned: true, sourceKind: "api" }
    });
    expect(
      validateListLeadsQuery(
        params(`ownerTenantUserId=${OWNER}&unassigned=false`)
      )
    ).toMatchObject({
      valid: true,
      value: { unassigned: false, ownerTenantUserId: OWNER }
    });
  });

  test.each(SOURCE_KINDS)("every source kind (%s) is accepted", (kind) => {
    expect(validateListLeadsQuery(params(`sourceKind=${kind}`)).valid).toBe(
      true
    );
  });

  test.each([
    [
      "an owner together with unassigned",
      `unassigned=true&ownerTenantUserId=${OWNER}`
    ],
    ["unassigned that is not a boolean", "unassigned=1"],
    ["a source kind that is not in the closed list", "sourceKind=fax"],
    ["an empty source kind", "sourceKind="],
    ["an upper-case source kind", "sourceKind=API"]
  ])("refuses %s", (_name, query) => {
    expect(validateListLeadsQuery(params(query)).valid).toBe(false);
  });

  test("an error never echoes the value", () => {
    const result = validateListLeadsQuery(params("sourceKind=secret-value"));

    expect(result.valid).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });
});

describe("validateStageCountsQuery", () => {
  test("the list's filters minus the stage category and the paging", () => {
    expect(
      validateStageCountsQuery(
        params(`pipelineId=${OWNER}&sourceKind=manual&unassigned=true`)
      )
    ).toEqual({
      valid: true,
      value: {
        pipelineId: OWNER,
        ownerTenantUserId: null,
        unassigned: true,
        sourceKind: "manual",
        name: null
      }
    });
    expect(validateStageCountsQuery(params(""))).toEqual({
      valid: true,
      value: {
        pipelineId: null,
        ownerTenantUserId: null,
        unassigned: false,
        sourceKind: null,
        name: null
      }
    });
  });

  test.each([
    ["the stage category (the counts are per stage)", "stageCategory=new"],
    ["paging", "limit=10"],
    ["a cursor", "cursor=abc"],
    ["includeDeleted (only live leads are counted)", "includeDeleted=true"],
    [
      "an owner together with unassigned",
      `unassigned=true&ownerTenantUserId=${OWNER}`
    ],
    ["a pipeline that is not a uuid", "pipelineId=nope"]
  ])("refuses %s", (_name, query) => {
    expect(validateStageCountsQuery(params(query)).valid).toBe(false);
  });
});

describe("the contract and the plan prerequisites", () => {
  const spec = parseYaml(read("openapi/modules/crm-leads.openapi.yaml")) as any;

  test("GET /leads declares the new filters, and the counts route is documented", () => {
    const names = spec.paths["/api/v1/crm-leads/leads"].get.parameters
      .map((p: any) => p.name)
      .filter(Boolean);

    expect(names).toEqual(
      expect.arrayContaining([
        "unassigned",
        "sourceKind",
        "pipelineId",
        "ownerTenantUserId"
      ])
    );

    const counts = spec.paths["/api/v1/crm-leads/leads/stage-counts"].get;

    expect(counts.operationId).toBe("countCrmLeadsByStage");
    expect(counts.parameters.map((p: any) => p.name).filter(Boolean)).toEqual(
      expect.arrayContaining([
        "pipelineId",
        "ownerTenantUserId",
        "unassigned",
        "sourceKind"
      ])
    );
    expect(spec.components.schemas.CrmSourceKind.enum).toEqual([
      ...SOURCE_KINDS
    ]);
    expect(
      spec.components.schemas.CrmStageCounts.properties.byCategory.minItems
    ).toBe(6);
  });

  test("sql/820 is a partial index on the literal predicate the statements write", () => {
    const sql = read("sql/820_awcms_crm_leads_unassigned_index.sql");
    const directory = read(
      "src/modules/crm-leads/application/lead-directory.ts"
    );

    expect(sql).toContain("awcms_crm_leads_unassigned_idx");
    expect(sql).toContain("(tenant_id, pipeline_id, created_at DESC, id DESC)");
    expect(sql).toContain(
      "WHERE deleted_at IS NULL AND owner_tenant_user_id IS NULL"
    );
    // The statements spell the predicate as a LITERAL: a boolean parameter would
    // hide it from the planner and the index could never be used.
    expect(directory).toContain("tx`l.owner_tenant_user_id IS NULL`");
    expect(directory).toContain("tx`l.deleted_at IS NULL`");
  });

  test("the counts statement carries the covered pipelines (ADR-0181 section 5), and ONE function resolves them for the route and the screen (audit M4)", () => {
    const directory = read(
      "src/modules/crm-leads/application/lead-directory.ts"
    );
    const start = directory.indexOf("export async function countLeadsByStage");
    const body = directory.slice(start);
    const route = read("src/pages/api/v1/crm-leads/leads/stage-counts.ts");
    const scope = read("src/modules/crm-leads/application/lead-scope.ts");
    const shared = scope.slice(
      scope.indexOf("export async function scopedStageCounts")
    );
    const loaders = read("src/modules/crm-leads/application/screen-loaders.ts");

    expect(body).toContain('pipelinePredicate(tx, pipelineIds, "l.")');
    expect(body).toContain("pipelineIds !== null && pipelineIds.length === 0");
    // The raw counter REQUIRES the list (no optional default of "no restriction").
    expect(directory).toMatch(
      /\n {2}pipelineIds: readonly string\[\] \| null;/
    );
    // The shared function resolves the cover itself and builds the filter field by field.
    expect(shared).toContain(
      "await coveredPipelineIds(actor, guard, filter.pipelineId)"
    );
    expect(shared).toContain("pipelineIds: covered");
    expect(shared).not.toContain("...filter");
    // The route and the list screen call it, and neither calls the raw counter.
    expect(route).toContain("scopedStageCounts(");
    expect(loaders).toContain("scopedStageCounts(");
    expect(route).not.toContain("countLeadsByStage");
    expect(loaders).not.toContain("countLeadsByStage");
  });
});
