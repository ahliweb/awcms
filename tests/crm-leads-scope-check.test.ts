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
