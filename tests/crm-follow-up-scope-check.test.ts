/**
 * The static gate of ADR-0183 (`crm-follow-up:scope:check`, Issue #1813): every
 * route and loader that reads or writes a follow-up task, stop signal or rule
 * must decide the caller's business scope, and `crm_follow_up` must not grow its
 * own copy of the coverage rules.
 *
 * What is proven, each by its own breakage:
 *
 *   - on the real tree the gate is clean and its count is NOT zero, and it is
 *     the discovered count minus the exemptions (nothing lists routes);
 *   - a handler without a helper, one that decides only AFTER the idempotent
 *     runner, and one that names the helper only in a comment are findings;
 *   - a stale exemption is a finding, and finding no handler is a finding;
 *   - importing `crm_leads` or naming one of its tables from the module is a
 *     finding, while a comment that names them is not.
 */
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  LOADER_FILES,
  LOADER_SCOPE_HELPERS,
  ROUTES_ROOT,
  ROUTE_SCOPE_HELPERS,
  SCOPE_EXEMPTIONS,
  collectHandlers,
  collectScan,
  collectModuleSources,
  findBoundaryProblems,
  findImportBoundaryProblems,
  isComposedPortAdapter
} from "../scripts/crm-follow-up-scope-check";
import {
  findScopeProblems,
  sliceLoaders,
  sliceRouteHandlers
} from "../scripts/crm-leads-scope-check";

const route = (file: string, source: string) =>
  sliceRouteHandlers(file, source, ROUTE_SCOPE_HELPERS, {});

describe("crm-follow-up:scope:check on the real tree", () => {
  test("is clean, its count is not zero, and every non-exempt handler is covered", async () => {
    const handlers = await collectHandlers();
    const required = handlers.filter((h) => !(h.id in SCOPE_EXEMPTIONS));

    expect(findScopeProblems(handlers, SCOPE_EXEMPTIONS)).toEqual([]);
    expect(required.length).toBeGreaterThan(0);
    expect(required.every((h) => h.covered)).toBe(true);
    expect(required.length).toBe(
      handlers.length - Object.keys(SCOPE_EXEMPTIONS).length
    );
  });

  test("every task, stop-signal and rule handler and every loader is discovered, not listed by hand", async () => {
    const ids = (await collectHandlers()).map((h) => h.id);

    for (const expected of [
      "tasks/index.ts#GET",
      "tasks/[id]/index.ts#GET",
      "tasks/[id]/complete.ts#POST",
      "tasks/[id]/cancel.ts#POST",
      "leads/[leadId]/stop-signals.ts#GET",
      "leads/[leadId]/stop-signals.ts#POST",
      "rules/index.ts#GET",
      "rules/index.ts#POST",
      "rules/[id]/index.ts#GET",
      "rules/[id]/archive.ts#POST",
      "rules/[id]/revisions.ts#POST",
      "rules/pipeline-options.ts#GET",
      "rules/eligible-staff.ts#GET",
      "rules/simulate.ts#POST"
    ]) {
      expect(ids).toContain(expected);
    }

    for (const loader of ["loadWorklist", "loadTaskDetail", "loadRules"]) {
      expect(ids.some((id) => id === `${LOADER_FILES[0]}#${loader}`)).toBe(
        true
      );
    }
  });

  test("the module reads no crm_leads table and imports nothing from crm_leads", async () => {
    const sources = await collectModuleSources();

    expect(sources.length).toBeGreaterThan(0);
    expect(findBoundaryProblems(sources)).toEqual([]);
    expect(findImportBoundaryProblems(sources)).toEqual([]);
  });
});

describe("the per-handler rule", () => {
  test("a handler without a helper is a finding, and a covered GET does not excuse an uncovered POST of the same file", () => {
    const handlers = route(
      "tasks/x.ts",
      `import { ok } from "a";
export const GET = defineTenantRoute({ handler: async (c) => { await refuseUnlessTaskVisible(p, g, c.tx, c.tenantId, "i"); return ok({}); } });
export const POST = defineTenantRoute({ handler: async (c) => ok({}) });
`
    );
    const problems = findScopeProblems(handlers, {});

    expect(problems.map((p) => p.handler)).toEqual(["tasks/x.ts#POST"]);
  });

  test("a helper named only in a comment, a string or a dead branch does not count", () => {
    const handlers = route(
      "tasks/y.ts",
      `export const GET = defineTenantRoute({ handler: async (c) => {
  // refuseUnlessTaskVisible(p, g)
  const label = "refuseUnlessTaskVisible(";
  if (false) { await refuseUnlessTaskVisible(p, g); }
  return ok({ label });
} });
`
    );

    expect(findScopeProblems(handlers, {})).toHaveLength(1);
  });

  test("deciding the scope only AFTER the idempotent runner is a finding (a replay would answer the stored success)", () => {
    const handlers = route(
      "tasks/z.ts",
      `export const POST = defineTenantRoute({ handler: async (c) => {
  return runIdempotent(c.tx, "t", "s", "k", "a", {}, async () => {
    await refuseUnlessTaskVisible(p, g, c.tx, c.tenantId, "i");
    return { status: 200, body: {} };
  });
} });
`
    );
    const problems = findScopeProblems(handlers, {});

    expect(problems.some((p) => /AFTER/.test(p.message))).toBe(true);
  });

  test("a stale exemption, an exemption of a covered handler and finding nothing are findings", () => {
    const covered = route(
      "tasks/c.ts",
      `export const GET = defineTenantRoute({ handler: async (c) => { await refuseUnlessTaskVisible(p, g, c.tx, c.tenantId, "i"); return ok({}); } });`
    );
    const plain = route(
      "settings.ts",
      `export const GET = defineTenantRoute({ handler: async () => ok({}) });`
    );

    const other = route(
      "tasks/o.ts",
      `export const GET = defineTenantRoute({ handler: async (c) => { await refuseUnlessTaskVisible(p, g, c.tx, c.tenantId, "i"); return ok({}); } });`
    );

    expect(
      findScopeProblems([...covered, ...plain, ...other], {
        "gone.ts#GET": "removed handler",
        "tasks/c.ts#GET": "covered after all",
        "settings.ts#GET": "configuration"
      }).map((p) => p.handler)
    ).toEqual(["gone.ts#GET", "tasks/c.ts#GET"]);
    expect(findScopeProblems([], {}).map((p) => p.handler)).toEqual([
      "(discovery)"
    ]);
  });

  test("a loader must name a loader helper", () => {
    const loaders = sliceLoaders(
      "f.ts",
      `export async function loadA() { return await context.scope.coveredPipelineIds(g); }
export async function loadB() { return 1; }`,
      LOADER_SCOPE_HELPERS,
      {}
    );

    expect(findScopeProblems(loaders, {}).map((p) => p.handler)).toEqual([
      "f.ts#loadB"
    ]);
  });
});

describe("the module boundary", () => {
  test("importing crm_leads, or naming one of its tables in code, is a finding; a comment is not", () => {
    expect(
      findImportBoundaryProblems([
        {
          file: "a.ts",
          source: `import { leadVisible } from "../../crm-leads/application/lead-scope";`
        }
      ])
    ).toHaveLength(1);
    expect(
      findBoundaryProblems([
        {
          file: "b.ts",
          source: "const q = tx`SELECT 1 FROM awcms_crm_pipelines`;"
        }
      ])
    ).toHaveLength(1); // a table named in a SQL template is exactly the read this forbids
    expect(
      findBoundaryProblems([
        { file: "c.ts", source: 'const t = "awcms_crm_leads";' }
      ])
    ).toHaveLength(0);
    expect(
      findBoundaryProblems([
        {
          file: "d.ts",
          source: "// awcms_crm_leads is a comment\nexport const x = 1;"
        }
      ])
    ).toEqual([]);
  });
});

describe("the per-path helper rule (audit LOW-1 of #1876)", () => {
  test("the real tree meets it", async () => {
    expect((await collectScan()).requiredProblems).toEqual([]);
  });

  /** The real route tree with one handler's helper call renamed to another scope helper. */
  async function mutated(file: string, from: string, to: string) {
    const root = await mkdtemp(path.join(tmpdir(), "fu-scope-"));

    try {
      const source = await readFile(path.join(ROUTES_ROOT, file), "utf8");

      expect(source).toContain(`${from}(`);
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(
        path.join(root, file),
        source.replaceAll(`${from}(`, `${to}(`)
      );

      return await collectScan(root, []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("a rule publish that drops refuseUnlessRuleVisible fails, although another scope helper keeps the generic rule satisfied", async () => {
    const scan = await mutated(
      "rules/[id]/revisions.ts",
      "refuseUnlessRuleVisible",
      "refuseUncoveredRulePipeline"
    );

    expect(findScopeProblems(scan.handlers, {})).toEqual([]);
    expect(scan.requiredProblems.map((p) => p.handler)).toEqual([
      "rules/[id]/revisions.ts#POST"
    ]);
  });

  test("a rule read that drops refuseUnlessRuleVisible (a list filter kept) fails", async () => {
    const scan = await mutated(
      "rules/[id]/index.ts",
      "refuseUnlessRuleVisible",
      "coveredPipelineIds"
    );

    expect(scan.requiredProblems.map((p) => p.handler)).toEqual([
      "rules/[id]/index.ts#GET"
    ]);
  });

  test("a task close and a lead's stop signals are held to their own helper too", async () => {
    expect(
      (
        await mutated(
          "tasks/[id]/cancel.ts",
          "refuseUnlessTaskVisible",
          "refuseUnlessRuleVisible"
        )
      ).requiredProblems.map((p) => p.handler)
    ).toEqual(["tasks/[id]/cancel.ts#POST"]);
    expect(
      (
        await mutated(
          "leads/[leadId]/stop-signals.ts",
          "refuseUnlessLeadStopVisible",
          "refuseUnlessTaskVisible"
        )
      ).requiredProblems.map((p) => p.handler)
    ).toEqual([
      "leads/[leadId]/stop-signals.ts#GET",
      "leads/[leadId]/stop-signals.ts#POST"
    ]);
  });
});

describe("the one reasoned exception: the consumer's composition root (Issue #1485 O2)", () => {
  const adapter = "../crm-leads/application/crm-lead-port-adapter";

  test("module.ts may import the CrmLeadPort adapter, and only that", () => {
    const at = (file: string, spec: string) =>
      findImportBoundaryProblems([
        { file, source: `const x = await import("${spec}");` }
      ]);

    expect(
      isComposedPortAdapter("src/modules/crm-follow-up/module.ts", adapter)
    ).toBe(true);
    expect(at("src/modules/crm-follow-up/module.ts", adapter)).toEqual([]);

    // The scope adapter, lead-scope and any other crm_leads file stay findings.
    for (const spec of [
      "../crm-leads/application/crm-lead-scope-port-adapter",
      "../crm-leads/application/lead-scope",
      "../crm-leads/application/crm-lead-port-adapter-extra",
      "../crm-leads/module"
    ]) {
      expect(at("src/modules/crm-follow-up/module.ts", spec)).toHaveLength(1);
    }

    // The same specifier anywhere else in crm_follow_up is a finding.
    expect(
      at("src/modules/crm-follow-up/application/contact-stop.ts", adapter)
    ).toHaveLength(1);
  });
});
