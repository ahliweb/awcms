/**
 * ADR-0193 step 2: the reason rules and the opt-out ledger of
 * `api:tenant-route:check`, proven in every failure direction over synthetic
 * contents, and once against the real tree.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  MIN_RATE_LIMIT_REASON_LENGTH,
  evaluateRateLimitLedger,
  extractRateLimitDeclarations,
  rateLimitReasonProblem
} from "../scripts/tenant-route-factory-check";
import { ROUTE_RATE_LIMIT_LEDGER } from "../scripts/lib/route-rate-limit-ledger";

const REASON =
  "This intake route owns a per-source limiter and has no authenticated principal to key a budget on.";
const FILE = "src/pages/api/v1/thing/index.ts";
const route = (rateLimit: string) => `
export const POST = defineClientCredentialTenantRoute({
  workClass: "interactive",
  ${rateLimit}
  handler: async () => ok({}),
});
`;
const ledgerFor = (reason = REASON) => ({
  [`${FILE}#POST`]: { kind: "optOut", reason }
});

describe("rate limit reason rules", () => {
  test("a real reason passes", () => {
    expect(rateLimitReasonProblem(REASON)).toBeUndefined();
  });

  test("missing, empty and whitespace reasons fail", () => {
    expect(rateLimitReasonProblem(undefined)).toBeDefined();
    expect(rateLimitReasonProblem("")).toBeDefined();
    expect(rateLimitReasonProblem("   ")).toBeDefined();
  });

  test("a reason below the minimum length fails", () => {
    expect(
      rateLimitReasonProblem("x".repeat(MIN_RATE_LIMIT_REASON_LENGTH - 1))
    ).toBeDefined();
  });

  test.each(["TODO", "temporary", "legacy", "for now", "later", "TBD"])(
    "a deferral word (%s) is not a reason",
    (word) => {
      expect(
        rateLimitReasonProblem(`${REASON} Marked ${word} until someone looks.`)
      ).toContain(word);
    }
  );
});

describe("rate limit declarations in a route file", () => {
  test("an opt-out with a string reason is read with its handler key", () => {
    const [found] = extractRateLimitDeclarations(
      FILE,
      route(`rateLimit: { optOut: "${REASON}" },`)
    );

    expect(found).toEqual({
      file: FILE,
      key: `${FILE}#POST`,
      kind: "optOut",
      reason: REASON
    });
  });

  test("a concatenated reason is decoded whole", () => {
    const [found] = extractRateLimitDeclarations(
      FILE,
      route(
        `rateLimit: { optOut: "${REASON.slice(0, 20)}" + "${REASON.slice(20)}" },`
      )
    );

    expect(found?.reason).toBe(REASON);
  });

  test("a max override reads its reason property", () => {
    const [found] = extractRateLimitDeclarations(
      FILE,
      route(`rateLimit: { class: "write", max: 400, reason: "${REASON}" },`)
    );

    expect(found?.kind).toBe("override");
    expect(found?.reason).toBe(REASON);
  });

  test("a class-only declaration and a comment are not declarations", () => {
    expect(
      extractRateLimitDeclarations(
        FILE,
        route(
          `// rateLimit: { optOut: "${REASON}" },\n  rateLimit: { class: "sensitive_write" },`
        )
      )
    ).toEqual([]);
  });
});

describe("opt-out ledger", () => {
  const optOut = route(`rateLimit: { optOut: "${REASON}" },`);

  test("a declared, ledgered, reasoned opt-out passes", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: optOut }],
      ledgerFor()
    );

    expect(result).toEqual({ badReason: [], unlisted: [], stale: [] });
  });

  test("an opt-out missing from the ledger FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: optOut }],
      {}
    );

    expect(result.unlisted).toEqual([`${FILE}#POST`]);
  });

  test("an opt-out with an empty reason FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: route(`rateLimit: { optOut: "" },`) }],
      ledgerFor("")
    );

    expect(result.badReason).toHaveLength(1);
  });

  test("an opt-out whose reason is not a literal FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: route(`rateLimit: { optOut: REASON },`) }],
      ledgerFor()
    );

    expect(result.badReason).toHaveLength(1);
  });

  test("a max override without a reason FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: route(`rateLimit: { max: 400 },`) }],
      { [`${FILE}#POST`]: { kind: "override", reason: "" } }
    );

    expect(result.badReason).toHaveLength(1);
  });

  test("a stale ledger entry whose route no longer opts out FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: route(`rateLimit: { class: "write" },`) }],
      ledgerFor()
    );

    expect(result.stale).toEqual([`${FILE}#POST`]);
  });

  test("a ledger entry for a deleted route FAILS", () => {
    expect(evaluateRateLimitLedger([], ledgerFor()).stale).toEqual([
      `${FILE}#POST`
    ]);
  });

  test("a reason that drifted from the ledger FAILS", () => {
    const result = evaluateRateLimitLedger(
      [{ path: FILE, content: optOut }],
      ledgerFor(`${REASON} Edited.`)
    );

    expect(result.stale).toEqual([`${FILE}#POST`]);
  });
});

describe("the real tree", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);

      return entry.isDirectory()
        ? walk(full)
        : entry.name.endsWith(".ts")
          ? [full]
          : [];
    });
  }

  test("the committed ledger matches every declaration in src/pages/api", () => {
    const files = walk("src/pages/api").map((file) => ({
      path: file.split(path.sep).join("/"),
      content: readFileSync(file, "utf8")
    }));

    expect(files.length).toBeGreaterThan(100);
    expect(evaluateRateLimitLedger(files, ROUTE_RATE_LIMIT_LEDGER)).toEqual({
      badReason: [],
      unlisted: [],
      stale: []
    });
    expect(Object.keys(ROUTE_RATE_LIMIT_LEDGER)).toContain(
      "src/pages/api/v1/auth/session-handoff/redeem.ts#POST"
    );
  });
});
