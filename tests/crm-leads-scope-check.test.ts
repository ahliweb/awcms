/**
 * The static gate of ADR-0181 (`crm-leads:scope:check`, Issue #1739): every
 * route and loader that reads or writes a lead must decide the caller's
 * business scope, and the gate must notice when it is not looking at anything.
 *
 * What is proven, each by its own breakage:
 *
 *   - on the real tree the gate is clean and its count is NOT zero, and it is
 *     the discovered count minus the exemptions (a route added next month is
 *     covered the day it lands, because nothing here lists routes);
 *   - a handler without a helper is a finding, judged per handler (a covered
 *     `GET` does not excuse an uncovered `PATCH` in the same file);
 *   - a stale or wrongly exempt handler is a finding;
 *   - finding no handler at all is a finding (renamed directory).
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  LOADER_FILES,
  REQUIRED_NAMED_HELPERS,
  SCOPE_EXEMPTIONS,
  collectHandlers,
  findScopeProblems,
  sliceLoaders,
  sliceRouteHandlers
} from "../scripts/crm-leads-scope-check";

describe("crm-leads:scope:check on the real tree", () => {
  test("is clean, its count is not zero, and every non-exempt handler is covered", async () => {
    const handlers = await collectHandlers();
    const required = handlers.filter((h) => !(h.id in SCOPE_EXEMPTIONS));

    expect(findScopeProblems(handlers)).toEqual([]);
    expect(handlers.length).toBeGreaterThan(0);
    expect(required.length).toBeGreaterThan(0);
    expect(required.every((h) => h.covered)).toBe(true);
    expect(required.length).toBe(
      handlers.length - Object.keys(SCOPE_EXEMPTIONS).length
    );
  });

  test("publishing a pipeline revision reads and moves leads, so it is covered and never exempt (audit HIGH-1 of #1814)", async () => {
    const handlers = await collectHandlers();
    const publish = handlers.find(
      (h) => h.id === "pipelines/[id]/revisions.ts#POST"
    );

    expect(publish?.covered).toBe(true);
    expect("pipelines/[id]/revisions.ts#POST" in SCOPE_EXEMPTIONS).toBe(false);
  });

  test("creating a pipeline decides the caller's scope and is never exempt (Issue #2153)", async () => {
    const handlers = await collectHandlers();
    const create = handlers.find((h) => h.id === "pipelines/index.ts#POST");

    expect(create?.covered).toBe(true);
    expect("pipelines/index.ts#POST" in SCOPE_EXEMPTIONS).toBe(false);
  });

  test("the lead routes and the loaders it must cover are all discovered (not a hand-written list)", async () => {
    const ids = (await collectHandlers()).map((h) => h.id);

    for (const expected of [
      "leads/index.ts#GET",
      "leads/index.ts#POST",
      "leads/lookup.ts#POST",
      "leads/merge.ts#POST",
      "leads/[id]/index.ts#GET",
      "leads/[id]/index.ts#PATCH",
      "leads/[id]/index.ts#DELETE",
      "leads/[id]/anonymize.ts#POST",
      "leads/[id]/assign.ts#POST",
      "leads/[id]/eligible-owners.ts#GET",
      "merges/[id]/revert.ts#POST",
      "conversions/[id]/reverse.ts#POST",
      "contact-link-evidence/index.ts#GET",
      "contact-link-evidence/[id]/revoke.ts#POST",
      "pipelines/[id]/revisions.ts#POST"
    ]) {
      expect(ids).toContain(expected);
    }

    for (const file of LOADER_FILES) {
      expect(ids.some((id) => id.startsWith(`${file}#load`))).toBe(true);
    }
  });
});

const ROUTE_SOURCE = (patchBody: string) => `
export const GET = defineTenantRoute({
  handler: async (context) => {
    return refuseUnlessLeadVisible(actor, guard, id);
  }
});

export const PATCH = defineTenantRoute({
  handler: async (context) => {
    ${patchBody}
  }
});
`;

describe("the rule, per handler", () => {
  test("a covered GET does not excuse an uncovered PATCH in the same file", () => {
    const handlers = sliceRouteHandlers(
      "leads/new-route.ts",
      ROUTE_SOURCE("return fetchLeadView(tx, tenantId, id);")
    );

    expect(handlers.map((h) => [h.id, h.covered])).toEqual([
      ["leads/new-route.ts#GET", true],
      ["leads/new-route.ts#PATCH", false]
    ]);

    const problems = findScopeProblems(handlers, {});

    expect(problems).toHaveLength(1);
    expect(problems[0]!.handler).toBe("leads/new-route.ts#PATCH");
  });

  test("a helper named only in a comment does not count", () => {
    const handlers = sliceRouteHandlers(
      "leads/x.ts",
      ROUTE_SOURCE(
        "// refuseUnlessLeadVisible(actor, guard, id)\n    return 1;"
      )
    );

    expect(handlers.find((h) => h.id.endsWith("#PATCH"))!.covered).toBe(false);
  });

  test("a loader is judged by its own body", () => {
    const loaders = sliceLoaders(
      "src/x.ts",
      `export async function loadA() { return screenLeadVisible(c, g, id); }
export async function loadB() { return fetchLeadView(tx, t, id); }`
    );

    expect(loaders.map((l) => [l.id, l.covered])).toEqual([
      ["src/x.ts#loadA", true],
      ["src/x.ts#loadB", false]
    ]);
  });

  test("a stale exemption, and one on a handler that is covered, are findings", () => {
    const handlers = sliceRouteHandlers(
      "leads/x.ts",
      ROUTE_SOURCE("return refuseUnlessLeadVisible(a, g, id);")
    );
    const problems = findScopeProblems(handlers, {
      "gone.ts#GET": "no longer there",
      "leads/x.ts#GET": "but it is covered now"
    });

    expect(problems.map((p) => p.handler).sort()).toEqual([
      "gone.ts#GET",
      "leads/x.ts#GET"
    ]);
  });

  test("finding no handler at all is a finding, never a quiet pass", async () => {
    expect(findScopeProblems([], {}).map((p) => p.handler)).toEqual([
      "(discovery)"
    ]);

    const empty = await mkdtemp(path.join(tmpdir(), "crm-scope-empty-"));

    try {
      await mkdir(path.join(empty, "leads"), { recursive: true });
      await writeFile(path.join(empty, "leads", "renamed.ts"), "export {};");

      expect(
        findScopeProblems(await collectHandlers(empty, []), {})
      ).not.toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  test("a new route file is covered without anyone listing it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "crm-scope-new-"));

    try {
      await mkdir(path.join(root, "leads"), { recursive: true });
      await writeFile(
        path.join(root, "leads", "brand-new.ts"),
        ROUTE_SOURCE("return fetchLeadView(tx, tenantId, id);")
      );

      const problems = findScopeProblems(await collectHandlers(root, []), {});

      expect(problems.map((p) => p.handler)).toEqual([
        "leads/brand-new.ts#PATCH"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** One handler `POST` whose body is `body`, the shape every route of the tree has. */
const postWith = (body: string) => `
export const POST = defineTenantRoute({
  handler: async (context) => {
    ${body}
  }
});
`;

const coveredPost = (source: string) =>
  sliceRouteHandlers("leads/x.ts", source).find((h) => h.id.endsWith("#POST"))
    ?.covered;

describe("the one accepted handler shape (audit L1 of #1814)", () => {
  const SHAPES: [string, string][] = [
    [
      "export async function <METHOD>",
      `export async function GET(context) { return refuseUnlessLeadVisible(a, g, id); }`
    ],
    [
      "export function <METHOD>",
      `export function PATCH(context) { return refuseUnlessLeadVisible(a, g, id); }`
    ],
    [
      "export const ALL",
      `export const ALL = defineTenantRoute({ handler: async () => refuseUnlessLeadVisible(a, g, id) });`
    ],
    [
      "export const OPTIONS",
      `export const OPTIONS = defineTenantRoute({ handler: async () => refuseUnlessLeadVisible(a, g, id) });`
    ],
    [
      "export const HEAD",
      `export const HEAD = defineTenantRoute({ handler: async () => refuseUnlessLeadVisible(a, g, id) });`
    ],
    ["export { x } from", `export { GET } from "../../leads/other";`],
    [
      "export { x as METHOD }",
      `const handler = defineTenantRoute({ handler: async () => refuseUnlessLeadVisible(a, g, id) });\nexport { handler as DELETE };`
    ],
    ["export * from", `export * from "../../leads/other";`],
    [
      "export default",
      `export default defineTenantRoute({ handler: async () => 1 });`
    ],
    [
      "a second declarator after a handler",
      `export const GET = defineTenantRoute({ handler: async () => refuseUnlessLeadVisible(a, g, id) }), ALL = 1;`
    ]
  ];

  for (const [name, source] of SHAPES) {
    test(`${name} is a finding of its own, and cannot be exempted`, () => {
      const handlers = sliceRouteHandlers("leads/shape.ts", source);
      const rejected = handlers.filter((h) => h.rejected);

      expect(rejected.length).toBeGreaterThan(0);

      const problems = findScopeProblems(
        [
          ...handlers,
          ...sliceRouteHandlers(
            "leads/ok.ts",
            ROUTE_SOURCE("return refuseUnlessLeadVisible(a, g, id);")
          )
        ],
        // Exempting the rejected id changes nothing.
        Object.fromEntries(rejected.map((h) => [h.id, "tried to exempt"]))
      );

      expect(
        problems.filter((p) => p.handler.startsWith("leads/shape.ts"))
      ).not.toEqual([]);
    });
  }

  test("the standard shape, with type exports and imports around it, is accepted", () => {
    const handlers = sliceRouteHandlers(
      "leads/ok.ts",
      `import { x } from "y";\nexport type Body = { a: 1 };\nexport interface Other { b: 2 }\n${postWith("return refuseUnlessLeadVisible(a, g, id);")}`
    );

    expect(handlers.map((h) => [h.id, h.covered, h.rejected])).toEqual([
      ["leads/ok.ts#POST", true, undefined]
    ]);
  });

  test("every file of the real tree is of the standard shape", async () => {
    expect((await collectHandlers()).filter((h) => h.rejected)).toEqual([]);
  });

  test("a loader spelled `export const load*` or re-exported is a finding", () => {
    for (const source of [
      `export const loadX = async () => screenLeadVisible(c, g, id);`,
      `export function loadY() { return screenLeadVisible(c, g, id); }`,
      `export { loadZ } from "./elsewhere";`
    ]) {
      expect(
        sliceLoaders("src/loaders.ts", source).filter((l) => l.rejected)
      ).not.toEqual([]);
    }
  });
});

describe("a helper counts only where it is CALLED in code that can run (audit L1 of #1814)", () => {
  const DEAD: [string, string][] = [
    ["a comment", "// refuseUnlessLeadVisible(a, g, id)\n    return 1;"],
    [
      "a block comment",
      "/* refuseUnlessLeadVisible(a, g, id) */\n    return 1;"
    ],
    [
      "a string",
      `const note = "refuseUnlessLeadVisible(a, g, id)";\n    return note;`
    ],
    [
      "`if (false)`",
      "if (false) {\n      return refuseUnlessLeadVisible(a, g, id);\n    }\n    return 1;"
    ],
    [
      "`if (0)`",
      "if (0) {\n      await leadVisible(a, g, id);\n    }\n    return 1;"
    ],
    ["`false &&`", "false && (await leadVisible(a, g, id));\n    return 1;"],
    [
      "after a `return`",
      "return 1;\n    return refuseUnlessLeadVisible(a, g, id);"
    ],
    [
      "after a `throw`",
      "throw new Error('no');\n    await refuseUnlessLeadVisible(a, g, id);"
    ],
    [
      "a local function nothing uses",
      "const unused = async () => refuseUnlessLeadVisible(a, g, id);\n    return 1;"
    ],
    [
      "a local function declaration nothing uses",
      "async function unused() {\n      return refuseUnlessLeadVisible(a, g, id);\n    }\n    return 1;"
    ],
    [
      "a local function used only by another unused one",
      "const inner = async () => leadVisible(a, g, id);\n    const outer = async () => inner();\n    return 1;"
    ]
  ];

  for (const [name, body] of DEAD) {
    test(`named only in ${name}: not covered`, () => {
      expect(coveredPost(postWith(body))).toBe(false);
    });
  }

  test("text that follows the handler (a function nothing exports, a top-level call) is not the handler's", () => {
    const source = `${postWith("return 1;")}
async function neverCalled(a, g, id) {
  return refuseUnlessLeadVisible(a, g, id);
}
const stray = refuseUnlessLeadVisible(a, g, id);
void stray;
`;

    expect(coveredPost(source)).toBe(false);
  });

  const LIVE: [string, string][] = [
    [
      "a plain call",
      "const refused = await refuseUnlessLeadVisible(a, g, id);\n    if (refused) return refused;\n    return 1;"
    ],
    [
      "a condition",
      "if (!(await pipelineVisible(a, g, id))) {\n      return notFound('Pipeline');\n    }\n    return 1;"
    ],
    [
      "a local function that IS called",
      "const decide = async () => refuseUnlessLeadVisible(a, g, id);\n    const refused = await decide();\n    return refused ?? 1;"
    ],
    [
      "a branch that can run",
      "if (flag) {\n      return refuseUnlessLeadVisible(a, g, id);\n    }\n    return 1;"
    ],
    [
      "an early `return` in a nested block before it",
      "if (x) {\n      return 2;\n    }\n    return refuseUnlessLeadVisible(a, g, id);"
    ]
  ];

  for (const [name, body] of LIVE) {
    test(`called in ${name}: covered`, () => {
      expect(coveredPost(postWith(body))).toBe(true);
    });
  }

  test("a loader is judged by the same rule", () => {
    const loaders = sliceLoaders(
      "src/x.ts",
      `export async function loadA() { return screenLeadVisible(c, g, id); }
export async function loadB() { if (false) { return screenLeadVisible(c, g, id); } return 1; }
export async function loadC() {
  return 1;
  return screenLeadVisible(c, g, id);
}`
    );

    expect(loaders.map((l) => [l.id, l.covered])).toEqual([
      ["src/x.ts#loadA", true],
      ["src/x.ts#loadB", false],
      ["src/x.ts#loadC", false]
    ]);
  });
});

describe("the scope is decided BEFORE the idempotent runner (audit M5)", () => {
  const problemsOf = (body: string) => {
    const handlers = sliceRouteHandlers("leads/order.ts", postWith(body));

    return findScopeProblems(handlers, {}).filter(
      (p) => p.handler === "leads/order.ts#POST"
    );
  };

  test("a helper that runs before the runner is fine", () => {
    expect(
      problemsOf(
        "const refused = await refuseUnlessLeadVisible(a, g, id);\n    if (refused) return refused;\n    return runIdempotent(tx, t, 's', k, u, p, async () => ({ status: 200, body: {} }));"
      )
    ).toEqual([]);
  });

  test("a helper only INSIDE the runner's callback is a finding: a replayed key would answer the stored success after the scope is gone", () => {
    const problems = problemsOf(
      "return runIdempotent(tx, t, 's', k, u, p, async () => {\n      const refused = await refuseUnlessLeadVisible(a, g, id);\n      if (refused) return refused;\n      return { status: 200, body: {} };\n    });"
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain("BEFORE");
  });

  test("a helper that runs after a runner that already returned is a finding", () => {
    expect(
      problemsOf(
        "const stored = await runIdempotent(tx, t, 's', k, u, p, async () => ({ status: 200, body: {} }));\n    await refuseUnlessLeadVisible(a, g, id);\n    return stored;"
      )
    ).toHaveLength(1);
  });

  test("the position is judged on live code: a helper named in a comment before the runner does not count", () => {
    expect(
      problemsOf(
        "// refuseUnlessLeadVisible(a, g, id)\n    return runIdempotent(tx, t, 's', k, u, p, async () => {\n      return refuseUnlessLeadVisible(a, g, id);\n    });"
      )
    ).toHaveLength(1);
  });

  test("a handler with no runner (a read) is unaffected", () => {
    expect(problemsOf("return refuseUnlessLeadVisible(a, g, id);")).toEqual([]);
  });

  test("on the real tree no handler decides its scope after its runner", async () => {
    const handlers = await collectHandlers();

    expect(handlers.filter((h) => h.scopeAfterRunner)).toEqual([]);
    // The rule is not looking at nothing: many handlers do have a runner.
    expect(handlers.filter((h) => h.hasRunner).length).toBeGreaterThan(10);
  });
});

describe("the funnel report goes through ONE scoped function (Issue #1681, ADR-0194)", () => {
  const FUNNEL_ROUTE = "reports/funnel.ts";
  const route = (body: string) => `
export const GET = defineTenantRoute({
  handler: async (context) => {
    ${body}
  }
});
`;

  test("the real route names scopedFunnelReport", async () => {
    const handlers = await collectHandlers();
    const found = handlers.find((h) => h.id === `${FUNNEL_ROUTE}#GET`);

    expect(found?.covered).toBe(true);
    expect(found?.missingNamedHelper).toBeFalsy();
  });

  test("a funnel route that reads the projection with its own pipeline list is a finding", () => {
    const handlers = sliceRouteHandlers(
      FUNNEL_ROUTE,
      route(
        "const covered = await coveredPipelineIds(actor, guard);\n    return ok(await readLeadFunnel(tx, tenantId, prepared, covered));"
      )
    );
    const problems = findScopeProblems(handlers, {});

    // Both the raw read and the missing named helper are findings.
    expect(problems.map((p) => p.handler)).toEqual([
      `${FUNNEL_ROUTE}#GET`,
      `${FUNNEL_ROUTE}#GET`
    ]);
    expect(problems.map((p) => p.message).join("\n")).toContain(
      "scopedFunnelReport"
    );
  });
});

describe("the stage counts go through ONE scoped function (audit M4)", () => {
  const COUNTS_ROUTE = "leads/stage-counts.ts";
  const route = (body: string) => `
export const GET = defineTenantRoute({
  handler: async (context) => {
    ${body}
  }
});
`;

  test("the real route and the real list loader name scopedStageCounts, and nothing calls the raw counter", async () => {
    const handlers = await collectHandlers();
    const route = handlers.find((h) => h.id === `${COUNTS_ROUTE}#GET`);
    const loader = handlers.find(
      (h) =>
        h.id ===
        "src/modules/crm-leads/application/screen-loaders.ts#loadLeadList"
    );

    expect(route?.covered).toBe(true);
    expect(loader?.covered).toBe(true);
    expect(Object.keys(REQUIRED_NAMED_HELPERS).sort()).toEqual([
      "leads/stage-counts.ts#GET",
      "reports/funnel.ts#GET",
      "src/modules/crm-leads/application/screen-loaders.ts#loadLeadList"
    ]);
    expect(handlers.filter((h) => h.missingNamedHelper)).toEqual([]);
    expect(handlers.filter((h) => h.rawCalls.length > 0)).toEqual([]);
  });

  test("the OLD shape (covered pipelines handed to the raw counter) is a finding", () => {
    const handlers = sliceRouteHandlers(
      COUNTS_ROUTE,
      route(
        "const pipelineIds = await coveredPipelineIds(actor, guard);\n    return ok(await countLeadsByStage(tx, tenantId, { ...prepared, pipelineIds }));"
      )
    );
    const problems = findScopeProblems(handlers, {});

    expect(problems.map((p) => p.handler)).toEqual([
      `${COUNTS_ROUTE}#GET`,
      `${COUNTS_ROUTE}#GET`
    ]);
    expect(problems.map((p) => p.message).join("\n")).toContain(
      "scopedStageCounts"
    );
  });

  test("calling the raw counter from ANY handler is a finding, even one that also names a scope helper", () => {
    const handlers = sliceRouteHandlers(
      "leads/other.ts",
      route(
        "await refuseUnlessLeadsVisible(a, g, ids);\n    return ok(await countLeadsByStage(tx, tenantId, f));"
      )
    );
    const problems = findScopeProblems(handlers, {});

    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain("countLeadsByStage");
  });

  test("the stage-counts route that forgets the shared function is a finding although it names another helper", () => {
    const handlers = sliceRouteHandlers(
      COUNTS_ROUTE,
      route(
        "const covered = await coveredPipelineIds(a, g);\n    return ok(covered);"
      )
    );

    expect(
      findScopeProblems(handlers, {})
        .map((p) => p.message)
        .join("\n")
    ).toContain("scopedStageCounts");
  });

  test("the same route naming the shared function is clean", () => {
    const handlers = sliceRouteHandlers(
      COUNTS_ROUTE,
      route("return ok(await scopedStageCounts(actor, guard, filter));")
    );

    expect(findScopeProblems(handlers, {})).toEqual([]);
  });

  test("a loader is held to the same two rules", () => {
    const file = "src/modules/crm-leads/application/screen-loaders.ts";
    const bad = sliceLoaders(
      file,
      `export async function loadLeadList() {
  const covered = await screenCoveredPipelineIds(c, g);
  return countLeadsByStage(tx, tenantId, { pipelineIds: covered });
}`
    );
    const good = sliceLoaders(
      file,
      `export async function loadLeadList() {
  return scopedStageCounts(actor, g, filter);
}`
    );

    expect(findScopeProblems(bad, {}).length).toBeGreaterThan(0);
    expect(findScopeProblems(good, {})).toEqual([]);
  });
});

describe("the tenant-wide-only catalogue routes are covered by their helper, not exempt (audit M3)", () => {
  test("the four configure handlers call refuseUnlessTenantWide and are not in the exemption list", async () => {
    const handlers = await collectHandlers();

    for (const id of [
      "milestone-types/index.ts#POST",
      "milestone-types/[id].ts#PATCH",
      "extension-fields/index.ts#POST",
      "extension-fields/[id].ts#PATCH"
    ]) {
      expect(id in SCOPE_EXEMPTIONS, id).toBe(false);
      expect(handlers.find((h) => h.id === id)?.covered, id).toBe(true);
    }

    // The two reads stay exempt: they carry no lead and are read by anyone who may read leads.
    expect("milestone-types/index.ts#GET" in SCOPE_EXEMPTIONS).toBe(true);
    expect("extension-fields/index.ts#GET" in SCOPE_EXEMPTIONS).toBe(true);
  });

  test("removing the helper from one of them is a finding", () => {
    const handlers = sliceRouteHandlers(
      "milestone-types/index.ts",
      `export const POST = defineTenantRoute({
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);
    return runIdempotent(tx, t, 's', k, u, p, async () => ({ status: 201, body: {} }));
  }
});`
    );

    expect(
      findScopeProblems(handlers, SCOPE_EXEMPTIONS).map((p) => p.handler)
    ).toContain("milestone-types/index.ts#POST");
  });
});
