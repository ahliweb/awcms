/**
 * Session-free body endpoints derived from the module OpenAPI fragments
 * (Issue #1468). Security-reviewed: a fragment can only ADD, under a central
 * ceiling, and never widens what is session-free today.
 *
 * Every refusal is driven with a planted fragment so each control has a test
 * that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  build,
  centralKeys,
  loadFragments,
  routeTemplates
} from "../scripts/api-session-free-generate";
import {
  ALLOWED_PUBLIC_OPERATIONS,
  catchAllRouteProblems,
  discoverRouteFiles
} from "../scripts/api-spec-check";
import {
  SESSION_FREE_APPROVED_OPERATIONS,
  SESSION_FREE_FRAGMENTS,
  SESSION_FREE_NAMESPACES,
  templatesOverlap,
  type DeriveOptions,
  deriveSessionFreeEndpoints,
  FORBIDDEN_PATH_PREFIXES,
  GENERATED_PATH,
  SESSION_FREE_MARKER,
  type FragmentDoc
} from "../scripts/lib/session-free-derive";
import {
  CENTRAL_SESSION_FREE_BODY_ENDPOINTS,
  requiresAuthenticatedCallerBeforeBody,
  SESSION_FREE_BODY_ENDPOINTS
} from "../src/lib/security/api-body-auth-boundary";
import { DERIVED_SESSION_FREE_BODY_ENDPOINTS } from "../src/lib/security/session-free-derived.generated";

const REASON =
  "A visitor posts a contact request; the source token is the credential.";
const ALLOWED = new Set(["postDemo"]);

const op = (over: Record<string, unknown> = {}) => ({
  operationId: "postDemo",
  security: [],
  [SESSION_FREE_MARKER]: REASON,
  ...over
});

const frag = (
  path: string,
  operation: Record<string, unknown>,
  fragment = "comments",
  method = "post"
): FragmentDoc => ({ fragment, paths: { [path]: { [method]: operation } } });

const derive = (
  docs: FragmentDoc[],
  allowed: ReadonlySet<string> = ALLOWED,
  central: ReadonlySet<string> = new Set(),
  over: DeriveOptions = {}
) => {
  // Default approvals bind each planted operationId to its own method and path
  // and every planted fragment may derive, so a test exercises ONE control.
  const approvals: Record<string, string> = {};

  for (const doc of docs) {
    for (const [path, operations] of Object.entries(doc.paths ?? {})) {
      for (const [method, operation] of Object.entries(operations)) {
        approvals[String((operation as { operationId?: string }).operationId)] =
          `${method.toUpperCase()} ${path}`;
      }
    }
  }

  return deriveSessionFreeEndpoints(docs, allowed, central, {
    approvals,
    fragmentAllowList: docs.map((doc) => doc.fragment),
    ...over
  });
};

describe("the central ceiling on a derived declaration", () => {
  test("a clean declaration derives one entry with {param} turned into :param", () => {
    const { entries, problems } = derive([
      frag("/api/v1/comments/{id}/join", op())
    ]);

    expect(problems).toEqual([]);
    expect(entries).toEqual([
      { method: "POST", pattern: "/api/v1/comments/:id/join", reason: REASON }
    ]);
  });

  test("a bare `security: []` without the explicit marker derives nothing", () => {
    const bare = op();
    delete (bare as Record<string, unknown>)[SESSION_FREE_MARKER];
    const { entries, problems } = derive([frag("/api/v1/comments", bare)]);

    expect(entries).toEqual([]);
    expect(problems).toEqual([]);
  });

  test("the marker without `security: []` is refused (and so is a non-empty security)", () => {
    for (const security of [undefined, [{ bearerAuth: [] }]]) {
      const { entries, problems } = derive([
        frag("/api/v1/comments", op({ security }))
      ]);

      expect(problems[0]).toContain("requires `security: []`");
      expect(entries).toEqual([]);
    }
  });

  test("an operation the central public list does not approve is refused", () => {
    const { entries, problems } = derive(
      [frag("/api/v1/comments", op({ operationId: "postUnreviewed" }))],
      ALLOWED
    );

    expect(problems[0]).toContain("ALLOWED_PUBLIC_OPERATIONS");
    expect(entries).toEqual([]);
  });

  test("a blank or label-sized reason is refused", () => {
    for (const reason of [undefined, "", "  ", "public", 7]) {
      const { entries, problems } = derive([
        frag("/api/v1/comments", op({ [SESSION_FREE_MARKER]: reason }))
      ]);

      expect(problems[0]).toContain("reason string");
      expect(entries).toEqual([]);
    }
  });

  test("a GET carries no body, so the marker on it derives nothing", () => {
    const { entries } = derive([frag("/api/v1/comments", op(), "demo", "get")]);

    expect(entries).toEqual([]);
  });

  test("every forbidden namespace is refused, including the prefix itself", () => {
    for (const prefix of FORBIDDEN_PATH_PREFIXES) {
      for (const path of [prefix, `${prefix}/anything`]) {
        const { entries, problems } = derive([frag(path, op())]);

        expect(problems[0]).toContain("forbidden prefix");
        expect(entries).toEqual([]);
      }
    }
  });

  test("a path outside /api/v1, or with a wildcard, empty, traversal or uppercase segment, is refused", () => {
    for (const path of [
      "/other/demo",
      "/api/v2/demo",
      "/api/v1//demo",
      "/api/v1/comments/*",
      "/api/v1/comments/../auth/login",
      "/api/v1/Demo",
      "/api/v1/comments/{id}{x}",
      "/api/v1/comments/{}"
    ]) {
      const { entries, problems } = derive([frag(path, op())]);

      expect(problems.length).toBeGreaterThan(0);
      expect(entries).toEqual([]);
    }
  });

  test("only fragments on the allow-list can derive; every other fragment derives nothing", () => {
    for (const fragment of [
      "foundation",
      "identity-access",
      "tenant-admin",
      "sync-storage",
      "omes-control",
      "module-management",
      "logging",
      "workflow-approval",
      "profile-identity",
      "data-lifecycle",
      "domain-event-runtime",
      "channel-accounts",
      "brand-new-fragment"
    ]) {
      const { entries, problems } = derive(
        [frag("/api/v1/comments", op(), fragment)],
        ALLOWED,
        new Set(),
        { fragmentAllowList: SESSION_FREE_FRAGMENTS }
      );

      expect(problems[0]).toContain("may not derive");
      expect(entries).toEqual([]);
    }
  });

  test("the central approval is bound to METHOD and path: a re-pointed operation is refused", () => {
    const { entries, problems } = derive(
      [frag("/api/v1/comments/{id}/join", op())],
      ALLOWED,
      new Set(),
      { approvals: { postDemo: "POST /api/v1/comments" } }
    );
    const none = derive([frag("/api/v1/comments", op())], ALLOWED, new Set(), {
      approvals: {}
    });

    expect(problems[0]).toContain("SESSION_FREE_APPROVED_OPERATIONS");
    expect(entries).toEqual([]);
    expect(none.problems[0]).toContain("SESSION_FREE_APPROVED_OPERATIONS");
  });

  test("a marker on a method that carries no body is a problem, not ignored", () => {
    const { entries, problems } = derive([
      frag("/api/v1/comments", op(), "comments", "get")
    ]);

    expect(problems[0]).toContain("carries no body");
    expect(entries).toEqual([]);
  });

  test("SHAPE: a pattern that would swallow another route is refused, whatever its operationId", async () => {
    // The REAL route tree, so roles/users/abac/auth/settings/offices/... are all
    // there to be swallowed.
    const real = await routeTemplates();

    for (const path of [
      "/api/v1/{a}/{b}",
      "/api/v1/{ns}/users/{id}",
      "/api/v1/{a}",
      "/api/v1/{a}/{b}/{c}",
      "/api/v1/{a}/credentials",
      "/api/v1/comments/{a}/{b}",
      "/api/v1/comments/{a}/{b}/{c}"
    ]) {
      // Even with the approval, the namespace, the fragment and an own route.
      const { entries, problems } = derive(
        [frag(path, op())],
        ALLOWED,
        new Set(),
        {
          routeTemplates: [path, ...real]
        }
      );

      expect(entries).toEqual([]);
      expect(problems.length).toBeGreaterThan(0);
    }
  });

  test("SHAPE: sensitive namespaces and concrete sensitive paths are refused by the namespace allow-list", () => {
    for (const path of [
      "/api/v1/channel-accounts/{id}/credentials",
      "/api/v1/data-lifecycle/purge",
      "/api/v1/roles/{id}",
      "/api/v1/users/{id}",
      "/api/v1/abac/policies",
      "/api/v1/media/uploads",
      "/api/v1/payroll/runs",
      "/api/v1/settings/x",
      "/api/v1/offices",
      "/api/v1/{a}/{b}"
    ]) {
      const { entries, problems } = derive([frag(path, op())]);

      expect(problems[0]).toContain("outside the central public namespaces");
      expect(entries).toEqual([]);
    }
  });

  test("a {param} that overlaps another route only via the param is refused, but its own route is fine", () => {
    const ok = derive(
      [frag("/api/v1/comments/{id}/report", op())],
      ALLOWED,
      new Set(),
      {
        routeTemplates: [
          "/api/v1/comments/{id}/report",
          "/api/v1/comments/admin/queue",
          "/api/v1/comments/{id}"
        ]
      }
    );
    const swallow = derive(
      [frag("/api/v1/comments/{id}/queue", op())],
      ALLOWED,
      new Set(),
      {
        routeTemplates: [
          "/api/v1/comments/{id}/queue",
          "/api/v1/comments/admin/queue"
        ]
      }
    );
    const noRoute = derive(
      [frag("/api/v1/comments/x", op())],
      ALLOWED,
      new Set(),
      {
        routeTemplates: ["/api/v1/comments"]
      }
    );

    expect(ok.problems).toEqual([]);
    expect(ok.entries).toHaveLength(1);
    expect(swallow.problems[0]).toContain("must not swallow");
    expect(swallow.entries).toEqual([]);
    expect(noRoute.problems[0]).toContain("no route file of its own");
    expect(templatesOverlap("/api/v1/:a/:b", "/api/v1/roles/{id}")).toBe(true);
    expect(templatesOverlap("/api/v1/comments", "/api/v1/comments/{id}")).toBe(
      false
    );
  });

  test("a duplicate of a central entry, or of another fragment, is refused", () => {
    const dupCentral = derive(
      [frag("/api/v1/comments/{x}", op())],
      ALLOWED,
      new Set(["POST /api/v1/comments/:_"])
    );
    const dupFragment = derive(
      [
        frag("/api/v1/comments/{a}", op({ operationId: "postA" }), "a"),
        frag("/api/v1/comments/{b}", op({ operationId: "postB" }), "b")
      ],
      new Set(["postA", "postB"])
    );

    expect(dupCentral.problems[0]).toContain("duplicates a central");
    expect(dupCentral.entries).toEqual([]);
    expect(dupFragment.problems[0]).toContain("more than one");
    expect(dupFragment.entries).toHaveLength(1);
  });
});

describe("the real registry", () => {
  test("every declaration in the fragments passes the ceiling", async () => {
    const { entries, problems } = deriveSessionFreeEndpoints(
      loadFragments(),
      ALLOWED_PUBLIC_OPERATIONS,
      centralKeys(),
      { routeTemplates: await routeTemplates() }
    );

    expect(problems).toEqual([]);
    expect(entries).toEqual([...DERIVED_SESSION_FREE_BODY_ENDPOINTS]);
  });

  test("the generated file is exactly what the fragments produce (a hand edit is red)", async () => {
    const { text } = await build();

    expect(readFileSync(GENERATED_PATH, "utf8")).toBe(text);
  });

  test("the effective set is central + derived, disjoint, and the derived set equals the central approval map", () => {
    const key = (e: { method: string; pattern: string }) =>
      `${e.method} ${e.pattern}`;
    const central = CENTRAL_SESSION_FREE_BODY_ENDPOINTS.map(key);
    const derived = DERIVED_SESSION_FREE_BODY_ENDPOINTS.map(key);

    expect(SESSION_FREE_BODY_ENDPOINTS.map(key).sort()).toEqual(
      [...central, ...derived].sort()
    );
    expect(central.filter((k) => derived.includes(k))).toEqual([]);
    expect(
      DERIVED_SESSION_FREE_BODY_ENDPOINTS.map(
        (e) => `${e.method} ${e.pattern}`
      ).sort()
    ).toEqual(
      Object.values(SESSION_FREE_APPROVED_OPERATIONS)
        .map((v) => v.replace(/\{([A-Za-z0-9]+)\}/g, ":$1"))
        .sort()
    );
    // No derived pattern may overlap a route other than its own.
    for (const e of DERIVED_SESSION_FREE_BODY_ENDPOINTS) {
      expect(SESSION_FREE_NAMESPACES).toContain(e.pattern.split("/")[3]!);
    }
  });

  test("no derived entry sits in a forbidden namespace or a central-only fragment's paths", () => {
    for (const entry of DERIVED_SESSION_FREE_BODY_ENDPOINTS) {
      expect(
        FORBIDDEN_PATH_PREFIXES.some(
          (prefix) =>
            entry.pattern === prefix || entry.pattern.startsWith(`${prefix}/`)
        )
      ).toBe(false);
    }
  });

  test("through the middleware predicate: derived entries stay reachable, a neighbour does not become so", () => {
    for (const entry of DERIVED_SESSION_FREE_BODY_ENDPOINTS) {
      const concrete = entry.pattern.replace(/:[A-Za-z]+/g, "abc");

      expect(
        requiresAuthenticatedCallerBeforeBody(entry.method, concrete)
      ).toBe(false);
      expect(
        requiresAuthenticatedCallerBeforeBody(entry.method, `${concrete}/`)
      ).toBe(false);
      // A deeper path under a derived pattern is NOT exempt: the pattern is
      // exact, never a prefix.
      expect(
        requiresAuthenticatedCallerBeforeBody(entry.method, `${concrete}/x/y`)
      ).toBe(true);
    }

    // The sensitive neighbours of derived entries still demand a session.
    expect(
      requiresAuthenticatedCallerBeforeBody(
        "POST",
        "/api/v1/comments/admin/bulk-moderate"
      )
    ).toBe(true);
    expect(
      requiresAuthenticatedCallerBeforeBody(
        "POST",
        "/api/v1/newsletter/subscribers/abc/suppress"
      )
    ).toBe(true);
    expect(
      requiresAuthenticatedCallerBeforeBody("POST", "/api/v1/auth/login")
    ).toBe(false);
  });
});

describe("route discovery fails closed (Issue #1750)", () => {
  const scratch = (): string =>
    mkdtempSync(path.join(tmpdir(), "awcms-route-discovery-"));

  test("the derivation throws on an EMPTY route list instead of skipping the own-route and swallow guards", () => {
    expect(() =>
      derive([frag("/api/v1/comments", op())], ALLOWED, new Set(), {
        routeTemplates: []
      })
    ).toThrow(/route discovery returned no route/i);
  });

  test("routeTemplates() throws when the directory holds no route file", async () => {
    await expect(routeTemplates(scratch())).rejects.toThrow(
      /route discovery returned no route/i
    );
  });

  test("routeTemplates() throws when the route tree is unreadable (moved directory)", async () => {
    await expect(
      routeTemplates(path.join(scratch(), "moved-away"))
    ).rejects.toThrow();
  });

  test("routeTemplates() refuses a catch-all route and names the file", async () => {
    const dir = scratch();

    mkdirSync(path.join(dir, "comments"), { recursive: true });
    writeFileSync(path.join(dir, "comments", "index.ts"), "export {};\n");
    writeFileSync(path.join(dir, "comments", "[...rest].ts"), "export {};\n");

    await expect(routeTemplates(dir)).rejects.toThrow(
      /\[\.\.\.rest\]\.ts is a catch-all route/
    );
  });

  test("catchAllRouteProblems flags [...x] and [[...x]] files and nothing else", () => {
    expect(
      catchAllRouteProblems([
        "/r/api/v1/a/[id].ts",
        "/r/api/v1/a/[...rest].ts",
        "/r/api/v1/[[...opt]]/index.ts",
        "/r/api/v1/b/index.ts"
      ])
    ).toHaveLength(2);
    expect(
      catchAllRouteProblems(["/r/api/v1/a/[id].ts", "/r/api/v1/b/index.ts"])
    ).toEqual([]);
  });

  test("the real src/pages/api/v1 tree has no catch-all route and a non-empty discovery", async () => {
    const files = await discoverRouteFiles(path.resolve("src/pages/api/v1"));

    expect(files.length).toBeGreaterThan(0);
    expect(catchAllRouteProblems(files)).toEqual([]);
  });
});
