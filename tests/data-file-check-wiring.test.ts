/**
 * `bun run check` refuses data files (internal cross-portfolio standard DL-140).
 *
 * The check could also live in the security workflow only. This repository is
 * public, though: a file that only CI refuses has already been pushed. The
 * `check` chain is what every contributor runs before a push, and the required
 * "Quality" job runs the same chain.
 *
 * What the check itself accepts and refuses is tested next to it, in
 * `tools/ci/data-files/data-file-check.test.ts`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "bun:test";

const { scripts } = JSON.parse(
  readFileSync(path.resolve(import.meta.dir, "..", "package.json"), "utf8")
) as { scripts: Record<string, string> };

test("the check chain refuses data files", () => {
  expect(scripts["data-files:check"]).toBe(
    "bun tools/ci/data-files/data-file-check.ts"
  );
  expect(
    (scripts.check ?? "").split("&&").map((step) => step.trim())
  ).toContain("bun run data-files:check");
});
