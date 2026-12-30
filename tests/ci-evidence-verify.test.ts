import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { buildEvidence } from "../scripts/ci-evidence";
import {
  artifactName,
  EXIT_CODES,
  judgeEvidence,
  parseArguments,
  selectCiRun,
  type HostedRun
} from "../scripts/ci-evidence-verify";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const directory = mkdtempSync(join(tmpdir(), "ci-evidence-verify-"));

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const hosted = (overrides: Partial<HostedRun> = {}): HostedRun => ({
  id: 123,
  run_attempt: 1,
  path: ".github/workflows/ci.yml",
  status: "completed",
  conclusion: "success",
  head_sha: SHA_A,
  repository: { full_name: "example/repo" },
  ...overrides
});

const evidence = (results: Record<string, string> = { quality: "success" }) =>
  buildEvidence({
    needs: Object.fromEntries(
      Object.entries(results).map(([id, result]) => [id, { result }])
    ),
    commitSha: SHA_A,
    ref: "refs/pull/1/merge",
    event: "pull_request",
    repository: "example/repo",
    workflow: "CI",
    runId: "123",
    runAttempt: "1",
    runnerOs: "Linux",
    runnerArch: "X64",
    bunVersion: "1.5.0",
    pinnedFiles: { "bun.lock": "lock" },
    workflowFiles: { ".github/workflows/ci.yml": "name: CI" }
  });

describe("ci-evidence-verify", () => {
  test("takes the newest CI run of the commit, never one of another commit or workflow", () => {
    expect(
      selectCiRun(
        [
          hosted({ id: 5 }),
          hosted({ id: 9, status: "in_progress" }),
          hosted({ id: 11, head_sha: SHA_B }),
          hosted({ id: 12, path: ".github/workflows/release.yml" })
        ],
        SHA_A
      )?.id
    ).toBe(9);
    expect(selectCiRun([hosted({ head_sha: SHA_B })], SHA_A)).toBeNull();
    expect(artifactName(hosted({ run_attempt: 3 }))).toBe("ci-evidence-123-3");
  });

  test("the document has to name the run it was read from", () => {
    expect(judgeEvidence(evidence(), SHA_A, hosted())).toBe("verified");
    expect(judgeEvidence(evidence(), SHA_A, hosted({ id: 124 }))).toBe(
      "INVALID"
    );
    expect(judgeEvidence(evidence(), SHA_A, hosted({ run_attempt: 2 }))).toBe(
      "INVALID"
    );
    expect(
      judgeEvidence(
        evidence(),
        SHA_A,
        hosted({ repository: { full_name: "other/repo" } })
      )
    ).toBe("INVALID");
  });

  test("a run that GitHub does not report as successful is never verified", () => {
    const judge = (conclusion: string | null) =>
      judgeEvidence(evidence(), SHA_A, hosted({ conclusion }));

    expect(judge("failure")).toBe("failed");
    expect(judge("cancelled")).toBe("incomplete");
    expect(judge(null)).toBe("incomplete");
  });

  test("only a verified run exits 0", () => {
    expect(
      Object.entries(EXIT_CODES)
        .filter(([, code]) => code === 0)
        .map(([verdict]) => verdict)
    ).toEqual(["verified"]);
  });

  test("an argument that is not understood is refused", () => {
    expect(parseArguments([])).toEqual({ sha: null, file: null });
    expect(parseArguments(["--sha", SHA_A.toUpperCase()])?.sha).toBe(SHA_A);
    for (const argv of [
      ["--sha"],
      ["--sha", "abc"],
      ["--sha", SHA_A, "--sha", SHA_B],
      ["--file", "--sha"],
      ["--force", "yes"]
    ]) {
      expect(parseArguments(argv)).toBeNull();
    }
  });

  test("the command reports each outcome of a file with its exit code", () => {
    const file = join(directory, "ci-evidence.json");
    const verify = (content: string, sha = SHA_A) => {
      writeFileSync(file, content);

      const result = Bun.spawnSync([
        process.execPath,
        "scripts/ci-evidence-verify.ts",
        "--sha",
        sha,
        "--file",
        file
      ]);

      return [result.exitCode, result.stdout.toString()] as const;
    };
    const text = JSON.stringify(evidence());

    expect(verify(text)[0]).toBe(0);
    expect(verify(text, SHA_B)[0]).toBe(3);
    expect(verify(text, SHA_B)[1]).toContain(SHA_A);
    expect(verify(JSON.stringify(evidence({ quality: "failure" })))[0]).toBe(1);
    expect(verify(JSON.stringify(evidence({ quality: "skipped" })))[0]).toBe(2);
    expect(verify("{}")[0]).toBe(1);
    expect(verify("not json")[0]).toBe(2);
  });

  test("the command reads the run and its artifact through gh", () => {
    // A stand-in for `gh`: the first call lists the runs, the second downloads.
    const gh = join(directory, "gh");
    const runs = join(directory, "runs.json");
    const artifact = join(directory, "artifact.json");

    writeFileSync(
      gh,
      `#!/bin/sh
if [ "$1" = api ]; then cat "${runs}"; exit; fi
test "$5" = ci-evidence-123-1 || exit 1
test -s "${artifact}" || { echo "no artifact" >&2; exit 1; }
cp "${artifact}" "$7/ci-evidence.json"
`
    );
    chmodSync(gh, 0o755);

    const verify = (list: HostedRun[], content: string) => {
      writeFileSync(runs, JSON.stringify({ workflow_runs: list }));
      writeFileSync(artifact, content);

      return Bun.spawnSync(
        [process.execPath, "scripts/ci-evidence-verify.ts", "--sha", SHA_A],
        {
          env: {
            ...process.env,
            PATH: `${directory}${delimiter}${process.env.PATH}`
          }
        }
      ).exitCode;
    };
    const text = JSON.stringify(evidence());

    expect(verify([hosted()], text)).toBe(0);
    expect(verify([hosted({ conclusion: "failure" })], text)).toBe(1);
    expect(verify([hosted({ conclusion: "cancelled" })], text)).toBe(2);
    expect(verify([], text)).toBe(2);
    expect(
      verify([hosted({ status: "in_progress", conclusion: null })], text)
    ).toBe(2);
    // The artifact expired, or arrived broken.
    expect(verify([hosted()], "")).toBe(2);
    expect(verify([hosted()], "{")).toBe(2);
  });
});
