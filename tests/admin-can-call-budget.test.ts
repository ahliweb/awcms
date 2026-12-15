/**
 * Issue #1965 (A-PERF-04): every `can(` call on an admin page is one full
 * authorization decision. Even with the per-render memo and quiet allows, the
 * number of probes per page is a cost, so it has a ceiling.
 *
 * The budget is today's maximum, with NO slack: `procurement.astro` holds 12 real calls (a 13th hit in a plain grep is a comment).
 * Raising it is a deliberate edit of `DEFAULT_BUDGET` (or an entry in
 * `PER_FILE_BUDGET`) in this file, with a reason in the diff. Prefer merging
 * probes into one capability check over raising the number.
 *
 * Counting rule: occurrences of the identifier `can(` (not `scan(`, `.can(`)
 * in the file with comments stripped. Cheap and conservative; a helper that
 * wraps `can` would be counted at its own call sites.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

const ROOT = "src/pages/admin";
const DEFAULT_BUDGET = 12;
/** Files allowed MORE than the default, with the reason. Empty today. */
const PER_FILE_BUDGET: Record<string, number> = {};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(astro|ts)$/.test(name)) out.push(path);
  }

  return out;
}

export function countCanCalls(source: string): number {
  return (stripComments(source).match(/(?<![\w.$])can(?:Show)?\(/g) ?? [])
    .length;
}

describe("admin pages: can() call budget", () => {
  test("the counter ignores comments and look-alikes", () => {
    expect(countCanCalls("// can(x)\nawait can(a); scan(b); o.can(c);")).toBe(
      1
    );
  });

  test("no admin page exceeds its budget", () => {
    const over = walk(ROOT)
      .map((file) => ({
        file,
        calls: countCanCalls(readFileSync(file, "utf8")),
        budget: PER_FILE_BUDGET[file] ?? DEFAULT_BUDGET
      }))
      .filter((row) => row.calls > row.budget);

    expect(over).toEqual([]);
  });

  test("the default budget is tight: some page uses all of it", () => {
    const max = Math.max(
      ...walk(ROOT).map((f) => countCanCalls(readFileSync(f, "utf8")))
    );
    expect(max).toBe(DEFAULT_BUDGET);
  });
});
