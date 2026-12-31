import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildEvidence,
  jobVerdict,
  readWorkspaceFiles,
  runVerdict,
  validateEvidence,
  verifyEvidenceForSha,
  type EvidenceInput
} from "../scripts/ci-evidence";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function input(overrides: Partial<EvidenceInput> = {}): EvidenceInput {
  return {
    needs: {
      quality: { result: "success" },
      hygiene: { result: "success" }
    },
    commitSha: SHA_A,
    ref: "refs/pull/1/merge",
    event: "pull_request",
    repository: "ahliweb/awcms",
    workflow: "CI",
    runId: "123",
    runAttempt: "1",
    runnerOs: "Linux",
    runnerArch: "X64",
    bunVersion: "1.4.5",
    pinnedFiles: { "bun.lock": "lock", "package.json": "{}" },
    workflowFiles: { ".github/workflows/ci.yml": "name: CI" },
    ...overrides
  };
}

describe("ci-evidence", () => {
  test("is deterministic and schema-valid", () => {
    const first = JSON.stringify(buildEvidence(input()));
    const second = JSON.stringify(buildEvidence(input()));
    expect(second).toBe(first);
    expect(validateEvidence(JSON.parse(first))).toEqual([]);
    expect(JSON.parse(first).verdict).toBe("verified");
  });

  test("job order in the input does not change the output", () => {
    const reordered = input({
      needs: { hygiene: { result: "success" }, quality: { result: "success" } }
    });
    expect(JSON.stringify(buildEvidence(reordered))).toBe(
      JSON.stringify(buildEvidence(input()))
    );
  });

  test("only success is verified; skipped, cancelled and unknown are never verified", () => {
    expect(jobVerdict("success")).toBe("verified");
    expect(jobVerdict("failure")).toBe("failed");
    for (const result of ["skipped", "cancelled", "", undefined, 7]) {
      expect(jobVerdict(result)).toBe("not_run");
    }
    expect(runVerdict([])).toBe("incomplete");
    expect(runVerdict([{ verdict: "verified" }, { verdict: "not_run" }])).toBe(
      "incomplete"
    );
    expect(runVerdict([{ verdict: "not_run" }, { verdict: "failed" }])).toBe(
      "failed"
    );
  });

  test("a failed job makes the run failed and the document stays valid", () => {
    const evidence = buildEvidence(
      input({ needs: { quality: { result: "failure" } } })
    );
    expect(evidence.verdict).toBe("failed");
    expect(validateEvidence(evidence)).toEqual([]);
  });

  test("evidence for another commit is STALE, never the run's verdict", () => {
    const evidence = buildEvidence(input());
    expect(verifyEvidenceForSha(evidence, SHA_A)).toBe("verified");
    expect(verifyEvidenceForSha(evidence, SHA_B)).toBe("STALE");
  });

  test("a verdict that does not follow from the job results is INVALID", () => {
    const evidence = buildEvidence(
      input({ needs: { quality: { result: "failure" } } })
    );

    for (const forged of [
      { ...evidence, verdict: "verified" },
      { ...evidence, jobs: [], verdict: "verified" },
      {
        ...evidence,
        jobs: [{ id: "quality", result: "failure", verdict: "verified" }],
        verdict: "verified"
      }
    ]) {
      expect(validateEvidence(forged)).toEqual([]);
      expect(verifyEvidenceForSha(forged, SHA_A)).toBe("INVALID");
    }
  });

  test("the evidence job waits for every other job of the workflow", () => {
    const { jobs } = Bun.YAML.parse(
      readFileSync(".github/workflows/ci.yml", "utf8")
    ) as { jobs: Record<string, { needs?: string[] }> };

    expect([...jobs.evidence!.needs!].sort()).toEqual(
      Object.keys(jobs)
        .filter((id) => id !== "evidence")
        .sort()
    );
  });

  test("a malformed document is INVALID, not trusted", () => {
    const evidence = buildEvidence(input());
    expect(
      verifyEvidenceForSha(
        { ...evidence, commit: { ...evidence.commit, sha: "abc" } },
        "abc"
      )
    ).toBe("INVALID");
    expect(verifyEvidenceForSha({ ...evidence, extra: 1 }, SHA_A)).toBe(
      "INVALID"
    );
    expect(verifyEvidenceForSha(null, SHA_A)).toBe("INVALID");
  });

  test("the pipeline digest changes when a workflow changes", () => {
    const changed = buildEvidence(
      input({ workflowFiles: { ".github/workflows/ci.yml": "name: CI2" } })
    );
    expect(changed.pipeline.digest).not.toBe(
      buildEvidence(input()).pipeline.digest
    );
  });

  test("the real workspace produces a valid document and the workflow wires it up", () => {
    const evidence = buildEvidence(
      input({ ...readWorkspaceFiles(process.cwd()) })
    );
    expect(validateEvidence(evidence)).toEqual([]);
    expect(Object.keys(evidence.pipeline.workflows)).toContain(
      ".github/workflows/ci.yml"
    );

    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    const job = ci.slice(ci.indexOf("\n  evidence:"));
    expect(job).toContain("if: always()");
    expect(job).toContain("scripts/ci-evidence.ts");
    expect(job).toMatch(/retention-days: \d+/);
    expect(job).toContain(
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
    );
    expect(job).toContain("contents: read");
  });
});
