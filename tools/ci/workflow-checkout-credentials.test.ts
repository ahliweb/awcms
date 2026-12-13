/**
 * Every `actions/checkout` that does not push must leave the token behind
 * (Issue #2000, finding F-SEC-07; zizmor's `artipacked` class).
 *
 * Without `persist-credentials: false`, `actions/checkout` writes an
 * `http.extraheader` holding `GITHUB_TOKEN` into `.git/config`. Every later
 * step that runs repository code -- `bun run ...`, a build script, a test --
 * can read it. Third parties are pinned by SHA here, so the practical risk is
 * small, but the release job carries `contents: write`, `id-token: write` and
 * `packages: write`, and that is the one worth hardening.
 *
 * zizmor reports this rule at Medium, and the security leg only blocks on High
 * (`PEMBLOKIR` in `tools/ci/l1/jalankan-l1.ts`), so the scanner alone would
 * never have failed the build for it. This test is the gate.
 *
 * It parses the YAML rather than grepping: a count of `persist-credentials`
 * lines matching a count of `checkout` lines says nothing about which step each
 * one belongs to.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

const WORKFLOW_DIR = path.join(
  import.meta.dir,
  "..",
  "..",
  ".github",
  "workflows"
);

/**
 * Steps that MUST keep the credential, by `<workflow>:<job>` and step index.
 *
 * Empty on purpose: no workflow in this repository pushes with git today
 * (`gh release create` in `release.yml` authenticates through the `GH_TOKEN`
 * environment variable, not through `.git/config`). An entry here needs a
 * reason in review, which is the point of making the exception explicit rather
 * than letting a missing option read as an oversight.
 */
const CREDENTIAL_KEEPERS: Readonly<Record<string, readonly number[]>> = {};

type Step = { uses?: string; with?: Record<string, unknown> };
type Workflow = { jobs?: Record<string, { steps?: Step[] }> };

function checkoutSteps(): {
  file: string;
  job: string;
  index: number;
  step: Step;
}[] {
  const found: { file: string; job: string; index: number; step: Step }[] = [];

  for (const file of readdirSync(WORKFLOW_DIR).sort()) {
    if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;

    const workflow = parse(
      readFileSync(path.join(WORKFLOW_DIR, file), "utf8")
    ) as Workflow;

    for (const [job, body] of Object.entries(workflow.jobs ?? {})) {
      (body.steps ?? []).forEach((step, index) => {
        if (step?.uses?.startsWith("actions/checkout@")) {
          found.push({ file, job, index, step });
        }
      });
    }
  }

  return found;
}

describe("checkout steps do not leave GITHUB_TOKEN in .git/config", () => {
  test("the workflows are parseable and really do check out the repository", () => {
    // A guard on the guard: if the parse silently yielded nothing, every
    // assertion below would pass while proving nothing.
    expect(checkoutSteps().length).toBeGreaterThanOrEqual(15);
  });

  test("every checkout sets persist-credentials: false, or is a declared keeper", () => {
    const offenders: string[] = [];

    for (const { file, job, index, step } of checkoutSteps()) {
      const keepers = CREDENTIAL_KEEPERS[`${file}:${job}`] ?? [];

      if (keepers.includes(index)) continue;

      // `false` exactly: the string "false" is truthy to the action, and an
      // omitted key defaults to persisting.
      if (step.with?.["persist-credentials"] !== false) {
        offenders.push(`${file} job ${job} step ${index}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  test("a declared keeper names a job that exists", () => {
    const pairs = new Set(
      checkoutSteps().map(({ file, job }) => `${file}:${job}`)
    );

    for (const key of Object.keys(CREDENTIAL_KEEPERS)) {
      expect(pairs).toContain(key);
    }
  });
});
