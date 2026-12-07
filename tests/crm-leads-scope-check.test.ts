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
      "a callback handed to the runner",
      "return runIdempotent(tx, async () => {\n      return leadVisible(a, g, id);\n    });"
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
