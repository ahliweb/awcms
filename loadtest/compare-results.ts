/**
 * `bun run loadtest:compare -- --before <run-id> --after <run-id> [--dir loadtest/results]`
 *
 * Reads `merged.json` of two runs (written by `loadtest:merge`) and prints the
 * deltas. Exit 0 when both are comparable, 1 when caveats apply (the table is
 * still printed), 2 when a `merged.json` is missing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { compareReports, renderComparison } from "./lib/compare";
import type { MergedReport } from "./lib/merge";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const RUN_ID = /^[a-z0-9-]{4,40}$/;
const beforeId = arg("before");
const afterId = arg("after");

if (!beforeId || !afterId || !RUN_ID.test(beforeId) || !RUN_ID.test(afterId)) {
  console.error("--before and --after run ids are required (a-z, 0-9, hyphen)");
  process.exit(64);
}

const root = arg("dir") ?? "loadtest/results";
const paths = [beforeId, afterId].map((id) => join(root, id, "merged.json"));

for (const p of paths) {
  if (!existsSync(p)) {
    console.error(`missing ${p}; run loadtest:merge for that run first`);
    process.exit(2);
  }
}

const [before, after] = paths.map(
  (p) => JSON.parse(readFileSync(p, "utf8")) as MergedReport
) as [MergedReport, MergedReport];
const comparison = compareReports(before, after);

console.log(renderComparison(comparison));
process.exit(comparison.comparable ? 0 : 1);
