/**
 * `bun run check` refuses data files (internal cross-portfolio standard DL-140).
 *
 * The check could also live in the security workflow only. This repository is
 * public, though: a file that only CI refuses has already been pushed. The
 * `check` chain can be run before a push, and the required "Quality" job runs
 * the same chain.
 *
 * That job sees the files as they are now. A file that one commit adds and the
 * next one takes out again is no longer there, but everybody can still read it
 * in the commits of the pull request. The security workflow has those commits,
 * so it reads them too. Merge commits are the exception (see `SECURITY.md`).
 *
 * What the check itself accepts and refuses is tested next to it, in
 * `tools/ci/data-files/data-file-check.test.ts`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";

const read = (file: string): string =>
  readFileSync(path.resolve(import.meta.dir, "..", file), "utf8");

const { scripts } = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};

const CHECK = "bun tools/ci/data-files/data-file-check.ts";

test("the check chain refuses data files", () => {
  expect(scripts["data-files:check"]).toBe(CHECK);
  expect(
    (scripts.check ?? "").split("&&").map((step) => step.trim())
  ).toContain("bun run data-files:check");
});

test("a pull request is also checked for data that a later commit took out", () => {
  const workflow = parseYaml(read(".github/workflows/keamanan.yml")) as {
    jobs: { keamanan: { steps: Record<string, unknown>[] } };
  };
  const job = workflow.jobs.keamanan;
  const stepWith = (key: string, text: string) =>
    job.steps.find((step) => String(step[key] ?? "").includes(text));

  // The whole step, so that nothing can be added that switches it off, such as
  // `continue-on-error` or a shell that does not run it.
  expect(stepWith("run", CHECK)).toEqual({
    name: "Data file check (commits of the pull request)",
    if: "github.event_name == 'pull_request'",
    env: {
      PR_BASE: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD: "${{ github.event.pull_request.head.sha }}"
    },
    run: `${CHECK} --range "$PR_BASE..$PR_HEAD"`
  });
  // A job that is skipped, or that may fail, still counts as a passed check.
  expect(job).not.toHaveProperty("if");
  expect(job).not.toHaveProperty("continue-on-error");
  // Without the whole history the commits of the range are missing.
  expect(stepWith("uses", "actions/checkout@")).toMatchObject({
    with: { "fetch-depth": 0 }
  });
});
