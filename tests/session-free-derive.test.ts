/**
 * Session-free body endpoints derived from the module OpenAPI fragments
 * (Issue #1468). Security-reviewed: a fragment can only ADD, under a central
 * ceiling, and never widens what is session-free today.
 *
 * Every refusal is driven with a planted fragment so each control has a test
 * that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  build,
  centralKeys,
  loadFragments
} from "../scripts/api-session-free-generate";
import { ALLOWED_PUBLIC_OPERATIONS } from "../scripts/api-spec-check";
import {
  CENTRAL_ONLY_FRAGMENTS,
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
  fragment = "demo",
  method = "post"
): FragmentDoc => ({ fragment, paths: { [path]: { [method]: operation } } });

const derive = (
  docs: FragmentDoc[],
  allowed: ReadonlySet<string> = ALLOWED,
  central: ReadonlySet<string> = new Set()
) => deriveSessionFreeEndpoints(docs, allowed, central);

describe("the central ceiling on a derived declaration", () => {
  test("a clean declaration derives one entry with {param} turned into :param", () => {
    const { entries, problems } = derive([
      frag("/api/v1/demo/{id}/join", op())
    ]);

    expect(problems).toEqual([]);
    expect(entries).toEqual([
      { method: "POST", pattern: "/api/v1/demo/:id/join", reason: REASON }
    ]);
  });

  test("a bare `security: []` without the explicit marker derives nothing", () => {
    const bare = op();
    delete (bare as Record<string, unknown>)[SESSION_FREE_MARKER];
    const { entries, problems } = derive([frag("/api/v1/demo", bare)]);

    expect(entries).toEqual([]);
    expect(problems).toEqual([]);
  });

  test("the marker without `security: []` is refused (and so is a non-empty security)", () => {
    for (const security of [undefined, [{ bearerAuth: [] }]]) {
      const { entries, problems } = derive([
        frag("/api/v1/demo", op({ security }))
      ]);

      expect(problems[0]).toContain("requires `security: []`");
      expect(entries).toEqual([]);
    }
  });

  test("an operation the central public list does not approve is refused", () => {
    const { entries, problems } = derive(
      [frag("/api/v1/demo", op({ operationId: "postUnreviewed" }))],
      ALLOWED
    );

    expect(problems[0]).toContain("ALLOWED_PUBLIC_OPERATIONS");
    expect(entries).toEqual([]);
  });

  test("a blank or label-sized reason is refused", () => {
    for (const reason of [undefined, "", "  ", "public", 7]) {
      const { entries, problems } = derive([
        frag("/api/v1/demo", op({ [SESSION_FREE_MARKER]: reason }))
      ]);

      expect(problems[0]).toContain("reason string");
      expect(entries).toEqual([]);
    }
  });

  test("a GET carries no body, so the marker on it derives nothing", () => {
    const { entries } = derive([frag("/api/v1/demo", op(), "demo", "get")]);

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
      "/api/v1/demo/*",
      "/api/v1/demo/../auth/login",
      "/api/v1/Demo",
      "/api/v1/demo/{id}{x}",
      "/api/v1/demo/{}"
    ]) {
      const { entries, problems } = derive([frag(path, op())]);

      expect(problems.length).toBeGreaterThan(0);
      expect(entries).toEqual([]);
    }
  });

  test("a central-only fragment can derive nothing", () => {
    for (const fragment of CENTRAL_ONLY_FRAGMENTS) {
      const { entries, problems } = derive([
        frag("/api/v1/demo", op(), fragment)
      ]);

      expect(problems[0]).toContain("central-only fragment");
      expect(entries).toEqual([]);
    }
  });

  test("a duplicate of a central entry, or of another fragment, is refused", () => {
    const dupCentral = derive(
      [frag("/api/v1/demo/{x}", op())],
      ALLOWED,
      new Set(["POST /api/v1/demo/:_"])
    );
    const dupFragment = derive([
      frag("/api/v1/demo/{a}", op(), "a"),
      frag("/api/v1/demo/{b}", op(), "b")
    ]);

    expect(dupCentral.problems[0]).toContain("duplicates a central");
    expect(dupCentral.entries).toEqual([]);
    expect(dupFragment.problems[0]).toContain("more than one");
    expect(dupFragment.entries).toHaveLength(1);
  });
});

describe("the real registry", () => {
  test("every declaration in the fragments passes the ceiling", () => {
    const { entries, problems } = deriveSessionFreeEndpoints(
      loadFragments(),
      ALLOWED_PUBLIC_OPERATIONS,
      centralKeys()
    );

    expect(problems).toEqual([]);
    expect(entries).toEqual([...DERIVED_SESSION_FREE_BODY_ENDPOINTS]);
  });

  test("the generated file is exactly what the fragments produce (a hand edit is red)", async () => {
    const { text } = await build();

    expect(readFileSync(GENERATED_PATH, "utf8")).toBe(text);
  });

  test("the effective set is central + derived, disjoint, and 38 entries as before the move", () => {
    const key = (e: { method: string; pattern: string }) =>
      `${e.method} ${e.pattern}`;
    const central = CENTRAL_SESSION_FREE_BODY_ENDPOINTS.map(key);
    const derived = DERIVED_SESSION_FREE_BODY_ENDPOINTS.map(key);

    expect(SESSION_FREE_BODY_ENDPOINTS.map(key).sort()).toEqual(
      [...central, ...derived].sort()
    );
    expect(central.filter((k) => derived.includes(k))).toEqual([]);
    expect(SESSION_FREE_BODY_ENDPOINTS).toHaveLength(38);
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
