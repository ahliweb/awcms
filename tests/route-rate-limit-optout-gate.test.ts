/**
 * ADR-0193 step 2: the reason rules and the opt-out ledger of
 * `api:tenant-route:check`, proven in every failure direction over synthetic
 * contents (including every way a declaration could escape a shape-based
 * parser), and once against the real tree.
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
const route = (rateLimit: string, before = "") => `
${before}
export const POST = defineClientCredentialTenantRoute({
  workClass: "interactive",
  ${rateLimit}
  handler: async () => ok({}),
});
`;
const ledgerFor = (reason = REASON) => ({
  [`${FILE}#POST`]: { kind: "optOut", reason }
});
const run = (content: string, ledger: Record<string, never> | object = {}) =>
  evaluateRateLimitLedger([{ path: FILE, content }], ledger as never);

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
    const { declarations, unparseable } = extractRateLimitDeclarations(
      FILE,
      route(`rateLimit: { optOut: "${REASON}" },`)
    );

    expect(unparseable).toEqual([]);
    expect(declarations).toEqual([
      { file: FILE, key: `${FILE}#POST`, kind: "optOut", reason: REASON }
    ]);
  });

  test("a concatenated reason is decoded whole", () => {
    const { declarations } = extractRateLimitDeclarations(
      FILE,
      route(
        `rateLimit: { optOut: "${REASON.slice(0, 20)}" + "${REASON.slice(20)}" },`
      )
    );

    expect(declarations[0]?.reason).toBe(REASON);
  });

  test("a max override reads its reason property", () => {
    const { declarations } = extractRateLimitDeclarations(
      FILE,
      route(`rateLimit: { class: "write", max: 400, reason: "${REASON}" },`)
    );

    expect(declarations[0]?.kind).toBe("override");
    expect(declarations[0]?.reason).toBe(REASON);
  });

  test("a class-only declaration and a commented-out one are not declarations", () => {
    expect(
      extractRateLimitDeclarations(
        FILE,
        route(
          `// rateLimit: { optOut: "${REASON}" },\n  rateLimit: { class: "sensitive_write" },`
        )
      )
    ).toEqual({ declarations: [], unparseable: [] });
  });

  test("a string with escapes decodes instead of throwing", () => {
    const { declarations, unparseable } = extractRateLimitDeclarations(
      FILE,
      route(
        `rateLimit: { optOut: 'It\\'s a \\x41 and \\u{42} and \\u0043 reason for the gate to read whole.' },`
      )
    );

    expect(unparseable).toEqual([]);
    expect(declarations[0]?.reason).toBe(
      "It's a A and B and C reason for the gate to read whole."
    );
  });
});

describe("escapes that a shape-based parser would miss now FAIL CLOSED", () => {
  const cases: [string, string, string][] = [
    ["an identifier value", "rateLimit: LIMIT,", ""],
    ["shorthand", "rateLimit,", ""],
    ["a ternary", `rateLimit: c ? { optOut: "${REASON}" } : undefined,`, ""],
    ["a call", "rateLimit: makeLimit(),", ""],
    [
      "a member assignment",
      "rateLimit: { class: 'write' },",
      "x.rateLimit = LIMIT;"
    ],
    [
      "a bracket assignment",
      "rateLimit: { class: 'write' },",
      'x["rateLimit"] = LIMIT;'
    ],
    [
      "a computed key",
      "rateLimit: { class: 'write' },",
      'const y = { ["rateLimit"]: LIMIT };'
    ],
    ["a spread in the factory config", "...shared,", ""],
    [
      "a spread inside the rateLimit body",
      `rateLimit: { ...base, optOut: "${REASON}" },`,
      ""
    ]
  ];

  test.each(cases)("%s is unparseable", (_name, line, before) => {
    const { unparseable } = extractRateLimitDeclarations(
      FILE,
      route(line, before)
    );

    expect(unparseable.length).toBeGreaterThan(0);
  });

  test("a quoted rateLimit key with a body is read as a declaration, never ignored", () => {
    const result = run(route(`"rateLimit": { "optOut": "${REASON}" },`));

    expect(result.unlisted.length + result.unparseable.length).toBeGreaterThan(
      0
    );
  });

  test("a member read, an optional type member and a local variable are not declarations", () => {
    const { declarations, unparseable } = extractRateLimitDeclarations(
      FILE,
      route(
        "",
        "type T = { rateLimit?: string };\nconst rateLimit = 1; const z = rateLimit + c.rateLimit;"
      )
    );

    expect({ declarations, unparseable }).toEqual({
      declarations: [],
      unparseable: []
    });
  });

  test("shorthand inner keys fail the literal-reason rule", () => {
    expect(
      run(route("rateLimit: { optOut },"), ledgerFor("")).badReason
    ).toHaveLength(1);
    expect(
      run(route("rateLimit: { max, reason },"), {
        [`${FILE}#POST`]: { kind: "override", reason: "" }
      }).badReason
    ).toHaveLength(1);
  });

  test("quoted inner keys are read", () => {
    const result = run(route(`rateLimit: { "max": 1 },`), {});

    expect(result.unlisted).toEqual([`${FILE}#POST`]);
    expect(result.badReason).toHaveLength(1);
  });

  test("a declaration on a line that starts with a block comment is still seen", () => {
    const result = run(
      route(`/* note */ rateLimit: { optOut: "${REASON}" },`),
      ledgerFor()
    );

    expect(result).toMatchObject({ unlisted: [], stale: [], badReason: [] });
    expect(
      extractRateLimitDeclarations(
        FILE,
        route(`/* note */ rateLimit: { optOut: "${REASON}" },`)
      ).declarations
    ).toHaveLength(1);
  });

  test("a multi-line template with a line starting with * does not hide a later declaration", () => {
    const content = route(
      `rateLimit: { optOut: "${REASON}" },`,
      "const sql = `\n * not a comment\n// nor this\n/* nor this`;"
    );

    expect(
      extractRateLimitDeclarations(FILE, content).declarations
    ).toHaveLength(1);
  });

  test("a trailing + VARIABLE or a method call on the literal is not a literal reason", () => {
    expect(
      run(route(`rateLimit: { optOut: "${REASON}" + SUFFIX },`), ledgerFor())
        .badReason
    ).toHaveLength(1);
    expect(
      run(
        route(`rateLimit: { optOut: "${REASON}".slice(0, 60) },`),
        ledgerFor()
      ).badReason
    ).toHaveLength(1);
  });

  test("an unterminated string makes the file unparseable", () => {
    expect(
      run(`export const POST = {\n  rateLimit: { optOut: "oops\n};`).unparseable
    ).toHaveLength(1);
  });

  test("a regex literal with a quote does not break the lexer", () => {
    const content = route(
      `rateLimit: { optOut: "${REASON}" },`,
      "const a = /[\"']x/.test(s); const b = 10 / 2 / 5;"
    );

    expect(extractRateLimitDeclarations(FILE, content).unparseable).toEqual([]);
  });
});

describe("opt-out ledger", () => {
  const optOut = route(`rateLimit: { optOut: "${REASON}" },`);

  test("a declared, ledgered, reasoned opt-out passes", () => {
    expect(run(optOut, ledgerFor())).toEqual({
      badReason: [],
      unlisted: [],
      stale: [],
      unparseable: [],
      duplicate: []
    });
  });

  test("an opt-out missing from the ledger FAILS", () => {
    expect(run(optOut).unlisted).toEqual([`${FILE}#POST`]);
  });

  test("an opt-out with an empty reason FAILS", () => {
    expect(
      run(route(`rateLimit: { optOut: "" },`), ledgerFor("")).badReason
    ).toHaveLength(1);
  });

  test("an opt-out whose reason is not a literal FAILS", () => {
    expect(
      run(route(`rateLimit: { optOut: REASON },`), ledgerFor()).badReason
    ).toHaveLength(1);
  });

  test("a max override without a reason FAILS", () => {
    expect(
      run(route(`rateLimit: { max: 400 },`), {
        [`${FILE}#POST`]: { kind: "override", reason: "" }
      }).badReason
    ).toHaveLength(1);
  });

  test("a stale ledger entry whose route no longer opts out FAILS", () => {
    expect(
      run(route(`rateLimit: { class: "write" },`), ledgerFor()).stale
    ).toEqual([`${FILE}#POST`]);
  });

  test("a ledger entry for a deleted route FAILS", () => {
    expect(evaluateRateLimitLedger([], ledgerFor()).stale).toEqual([
      `${FILE}#POST`
    ]);
  });

  test("a reason that drifted from the ledger FAILS", () => {
    expect(run(optOut, ledgerFor(`${REASON} Edited.`)).stale).toEqual([
      `${FILE}#POST`
    ]);
  });

  test("two declarations under one ledger key FAIL", () => {
    const twice = `export const POST = f({ a: { rateLimit: { optOut: "${REASON}" } }, b: { rateLimit: { optOut: "${REASON}" } } });`;

    expect(run(twice, ledgerFor()).duplicate).toEqual([`${FILE}#POST`]);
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

  test("the committed ledger matches every declaration under src, with nothing unparseable", () => {
    const files = walk("src")
      .map((file) => file.split(path.sep).join("/"))
      .map((file) => ({ path: file, content: readFileSync(file, "utf8") }));

    expect(files.length).toBeGreaterThan(1000);
    expect(evaluateRateLimitLedger(files, ROUTE_RATE_LIMIT_LEDGER)).toEqual({
      badReason: [],
      unlisted: [],
      stale: [],
      unparseable: [],
      duplicate: []
    });
    expect(Object.keys(ROUTE_RATE_LIMIT_LEDGER).sort()).toEqual([
      "src/pages/api/v1/auth/session-handoff/redeem.ts#POST",
      "src/pages/api/v1/auth/sessions/[id].ts#DELETE",
      "src/pages/api/v1/auth/sessions/end-everywhere.ts#POST",
      "src/pages/api/v1/auth/sessions/revoke-all.ts#POST"
    ]);
  });
});
