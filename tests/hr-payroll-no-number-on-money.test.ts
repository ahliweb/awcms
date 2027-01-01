/**
 * No `Number` or `parseFloat` conversion in the hr-payroll module (Issue #957,
 * security review PS-09, `docs/awcms/hr-payroll.md` section 17).
 *
 * Money stays exact: totals are `numeric(p,s)` in the database, and the
 * calculation carries integer minor units, never a JavaScript floating point.
 * A `Number(...)` or `parseFloat(...)` conversion is refused in module source
 * unless its exact line is listed below with the reason it never touches money.
 * Each case plants a violation, so the scanner is observed failing.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MODULE_DIR = join(import.meta.dir, "..", "src", "modules", "hr-payroll");

/** A bare `Number` (not `Number.isInteger` and the like) or a `parseFloat`. */
const FLOAT_CONVERSION = /\bNumber\b(?!\.)|\bparseFloat\b/;

/** Exact trimmed lines that convert a value which is not money. */
const ALLOWED_LINES: Record<string, string> = {
  "calculationRevision: Number(row.calculation_revision),":
    "a revision counter, not money",
  'const [year, month, day] = startsOn.split("-").map(Number) as [':
    "calendar date parts",
  'const [year, number] = month.split("-").map(Number) as [number, number];':
    "calendar year and month",
  'const [year, month] = dates.month.split("-").map(Number) as [':
    "calendar year and month"
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return entry.endsWith(".ts") ? [path] : [];
  });
}

function findFloatConversions(files: Record<string, string>): string[] {
  const hits: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    text.split("\n").forEach((line, index) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("//")) return;
      if (!FLOAT_CONVERSION.test(code)) return;
      if (Object.hasOwn(ALLOWED_LINES, code)) return;
      hits.push(`${name}:${index + 1}: ${code}`);
    });
  }
  return hits;
}

function readModuleSources(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of sourceFiles(MODULE_DIR)) {
    files[path] = readFileSync(path, "utf8");
  }
  return files;
}

describe("hr-payroll never converts a value with Number or parseFloat", () => {
  test("the module source has no such conversion outside the listed lines", () => {
    expect(findFloatConversions(readModuleSources())).toEqual([]);
  });

  test("every listed exception is still present, so the list cannot go stale", () => {
    const sources = Object.values(readModuleSources()).join("\n");
    for (const line of Object.keys(ALLOWED_LINES)) {
      expect(sources.includes(line)).toBe(true);
    }
  });

  test("a planted Number conversion of an amount is caught", () => {
    expect(
      findFloatConversions({ "f.ts": "const total = Number(row.net_pay);" })
    ).toHaveLength(1);
  });

  test("a planted parseFloat or Number.parseFloat of an amount is caught", () => {
    expect(
      findFloatConversions({ "f.ts": "const x = parseFloat(row.amount);" })
    ).toHaveLength(1);
    expect(
      findFloatConversions({
        "f.ts": "const x = Number.parseFloat(row.amount);"
      })
    ).toHaveLength(1);
  });

  test("a point-free Number passed to map is caught", () => {
    expect(
      findFloatConversions({ "f.ts": "const xs = row.amounts.map(Number);" })
    ).toHaveLength(1);
  });

  test("the revision exception does not cover the same call on money", () => {
    expect(
      findFloatConversions({
        "f.ts": "calculationRevision: Number(row.amount),"
      })
    ).toHaveLength(1);
  });

  test("Number.isSafeInteger, a longer identifier and a comment are left alone", () => {
    expect(
      findFloatConversions({
        "f.ts": [
          "const ok = Number.isSafeInteger(value);",
          "const x = approverRevealedNumber(row);",
          "// the old code used Number(amount) here",
          "* Number(amount) in a doc comment"
        ].join("\n")
      })
    ).toEqual([]);
  });
});
