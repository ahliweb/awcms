import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// Issue #2053: Bun before 1.4.5 (including the 1.3.0 and 1.4.0 floors) does not
// bind a plain JS array as a PostgreSQL array; the query fails with 22P02.
// `db.array(values, type)` works on every supported Bun, so any `= ANY (${...})`
// interpolation in scripts/ must either use it or be a pre-built SQL text
// constant (an expected `pg_get_expr` deparse, not a bound parameter).
const TEXT_CONSTANTS = new Set([
  "SIX_SOCIAL_PROVIDERS",
  "SOCIAL_PROVIDERS_ARRAY",
  "FAILURE_CODES_ARRAY",
  "ALLOWED_PHRASES_ARRAY",
  "SOCIAL_DISPATCH_EVENT_TYPES"
]);

describe("readiness ANY() array binding (#2053)", () => {
  test("no readiness script binds a raw JS array to = ANY (...)", async () => {
    const offenders: string[] = [];
    for await (const file of new Glob("scripts/**/*.ts").scan(".")) {
      const lines = (await Bun.file(file).text()).split("\n");
      lines.forEach((line, index) => {
        if (line.trimStart().startsWith("//")) return;
        for (const match of line.matchAll(
          /ANY\s*\(\$\{([^}]*(?:\}[^)]*)?)\}\)/g
        )) {
          const expr = (match[1] ?? "").trim();
          if (/^\w+\.array\(/.test(expr)) continue;
          if (TEXT_CONSTANTS.has(expr)) continue;
          if (expr.startsWith("deparsedTextArray(")) continue;
          offenders.push(`${file}:${index + 1}: ${expr}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
