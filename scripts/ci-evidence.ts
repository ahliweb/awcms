/**
 * ci-evidence.ts - per-commit CI evidence as a JSON document (Issue #2056).
 *
 * Owner decision 2026-12-16: evidence per commit SHA is kept as a JSON ARTIFACT
 * uploaded by the GitHub-hosted run. Nothing is committed to the repository.
 *
 * The `evidence` job in `.github/workflows/ci.yml` runs this after every other
 * job (`if: always()`), hands it the `needs` context and the run identity
 * through environment variables, and uploads the file it writes.
 *
 * Properties:
 * - Deterministic: the same inputs produce byte-identical output. There is no
 *   wall-clock time in the document; the run id and attempt identify it.
 * - No network, no secrets: it reads the workspace (workflow files, lockfile,
 *   package.json) and the environment variables listed in `readRunContext`.
 * - Fail closed: a job that was skipped or cancelled is `not_run`, never
 *   `verified`; an empty job list is `incomplete`.
 * - Stale detection: `verifyEvidenceForSha` reports `STALE` when the document
 *   names a different commit than the one a consumer is looking at.
 *
 * This script does not decide whether a pull request may merge. The required
 * checks and the branch ruleset do; this is the record of what ran.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";

export const EVIDENCE_SCHEMA_VERSION = 1;
export const EVIDENCE_KIND = "awcms.ci-evidence";

export type JobVerdict = "verified" | "failed" | "not_run";
export type RunVerdict = "verified" | "failed" | "incomplete";

export type EvidenceInput = {
  /** The `needs` context (`toJSON(needs)`): job id -> { result }. */
  needs: Record<string, { result?: unknown }>;
  commitSha: string;
  ref: string;
  event: string;
  repository: string;
  workflow: string;
  runId: string;
  runAttempt: string;
  runnerOs: string;
  runnerArch: string;
  bunVersion: string;
  /** File name -> file content, for the pinned inputs and the workflows. */
  pinnedFiles: Record<string, string>;
  workflowFiles: Record<string, string>;
};

export type CiEvidence = ReturnType<typeof buildEvidence>;

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

export function jobVerdict(result: unknown): JobVerdict {
  if (result === "success") return "verified";
  if (result === "failure") return "failed";
  // skipped, cancelled, missing or anything unknown is NOT verified.
  return "not_run";
}

export function runVerdict(
  jobs: readonly { verdict: JobVerdict }[]
): RunVerdict {
  if (jobs.length === 0) return "incomplete";
  if (jobs.some((job) => job.verdict === "failed")) return "failed";
  if (jobs.some((job) => job.verdict === "not_run")) return "incomplete";
  return "verified";
}

export function buildEvidence(input: EvidenceInput) {
  const jobs = Object.keys(input.needs)
    .sort()
    .map((id) => {
      const result = String(input.needs[id]?.result ?? "unknown");
      return { id, result, verdict: jobVerdict(result) };
    });

  const workflows = Object.fromEntries(
    Object.keys(input.workflowFiles)
      .sort()
      .map((file) => [file, sha256(input.workflowFiles[file]!)])
  );
  const pins = Object.fromEntries(
    Object.keys(input.pinnedFiles)
      .sort()
      .map((file) => [file, sha256(input.pinnedFiles[file]!)])
  );

  return {
    kind: EVIDENCE_KIND,
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    commit: { sha: input.commitSha, ref: input.ref, event: input.event },
    run: {
      repository: input.repository,
      workflow: input.workflow,
      id: input.runId,
      attempt: input.runAttempt
    },
    runner: { os: input.runnerOs, arch: input.runnerArch },
    tools: { bun: input.bunVersion },
    pins,
    pipeline: {
      workflows,
      digest: sha256(
        Object.entries(workflows)
          .map(([file, digest]) => `${file}:${digest}`)
          .join("\n")
      )
    },
    jobs,
    verdict: runVerdict(jobs)
  };
}

const SHA_PATTERN = "^[0-9a-f]{40}$";
const HEX_PATTERN = "^[0-9a-f]{64}$";

export const EVIDENCE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "kind",
    "schemaVersion",
    "commit",
    "run",
    "runner",
    "tools",
    "pins",
    "pipeline",
    "jobs",
    "verdict"
  ],
  properties: {
    kind: { const: EVIDENCE_KIND },
    schemaVersion: { const: EVIDENCE_SCHEMA_VERSION },
    commit: {
      type: "object",
      additionalProperties: false,
      required: ["sha", "ref", "event"],
      properties: {
        sha: { type: "string", pattern: SHA_PATTERN },
        ref: { type: "string", minLength: 1 },
        event: { type: "string", minLength: 1 }
      }
    },
    run: {
      type: "object",
      additionalProperties: false,
      required: ["repository", "workflow", "id", "attempt"],
      properties: {
        repository: { type: "string", minLength: 1 },
        workflow: { type: "string", minLength: 1 },
        id: { type: "string", pattern: "^[0-9]+$" },
        attempt: { type: "string", pattern: "^[0-9]+$" }
      }
    },
    runner: {
      type: "object",
      additionalProperties: false,
      required: ["os", "arch"],
      properties: {
        os: { type: "string", minLength: 1 },
        arch: { type: "string", minLength: 1 }
      }
    },
    tools: {
      type: "object",
      additionalProperties: false,
      required: ["bun"],
      properties: { bun: { type: "string", minLength: 1 } }
    },
    pins: {
      type: "object",
      additionalProperties: { type: "string", pattern: HEX_PATTERN }
    },
    pipeline: {
      type: "object",
      additionalProperties: false,
      required: ["workflows", "digest"],
      properties: {
        workflows: {
          type: "object",
          additionalProperties: { type: "string", pattern: HEX_PATTERN }
        },
        digest: { type: "string", pattern: HEX_PATTERN }
      }
    },
    jobs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "result", "verdict"],
        properties: {
          id: { type: "string", minLength: 1 },
          result: { type: "string", minLength: 1 },
          verdict: { enum: ["verified", "failed", "not_run"] }
        }
      }
    },
    verdict: { enum: ["verified", "failed", "incomplete"] }
  }
} as const;

const validateSchema = new Ajv({ strict: true }).compile(EVIDENCE_SCHEMA);

/** Returns the schema violations of a candidate document (empty when valid). */
export function validateEvidence(doc: unknown): string[] {
  if (validateSchema(doc)) return [];
  return (validateSchema.errors ?? []).map(
    (error) => `${error.instancePath || "/"} ${error.message ?? "invalid"}`
  );
}

export type SharedVerdict = RunVerdict | "STALE" | "INVALID";

/**
 * What a consumer may conclude about `expectedSha`: the document's own verdict
 * only when it is valid AND names that exact commit; otherwise STALE / INVALID.
 * A document whose verdicts do not follow from its job results is INVALID.
 */
export function verifyEvidenceForSha(
  doc: unknown,
  expectedSha: string
): SharedVerdict {
  if (validateEvidence(doc).length > 0) return "INVALID";
  const evidence = doc as CiEvidence;
  if (
    evidence.jobs.some((job) => job.verdict !== jobVerdict(job.result)) ||
    evidence.verdict !== runVerdict(evidence.jobs)
  ) {
    return "INVALID";
  }
  if (evidence.commit.sha !== expectedSha) return "STALE";
  return evidence.verdict;
}

function readRunContext(env: Record<string, string | undefined>) {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`ci-evidence: ${name} is required`);
    return value;
  };
  return {
    needs: JSON.parse(need("NEEDS_JSON")) as EvidenceInput["needs"],
    commitSha: need("EVIDENCE_COMMIT_SHA"),
    ref: need("GITHUB_REF"),
    event: need("GITHUB_EVENT_NAME"),
    repository: need("GITHUB_REPOSITORY"),
    workflow: need("GITHUB_WORKFLOW"),
    runId: need("GITHUB_RUN_ID"),
    runAttempt: need("GITHUB_RUN_ATTEMPT"),
    runnerOs: need("RUNNER_OS"),
    runnerArch: need("RUNNER_ARCH")
  };
}

export function readWorkspaceFiles(root: string) {
  const workflowDir = join(root, ".github", "workflows");
  const workflowFiles: Record<string, string> = {};
  for (const name of readdirSync(workflowDir).sort()) {
    if (/\.ya?ml$/.test(name)) {
      workflowFiles[`.github/workflows/${name}`] = readFileSync(
        join(workflowDir, name),
        "utf8"
      );
    }
  }
  const pinnedFiles = {
    "bun.lock": readFileSync(join(root, "bun.lock"), "utf8"),
    "package.json": readFileSync(join(root, "package.json"), "utf8")
  };
  return { workflowFiles, pinnedFiles };
}

function main(argv: string[]): number {
  const outIndex = argv.indexOf("--out");
  const out = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  if (!out) {
    console.error("usage: bun scripts/ci-evidence.ts --out <file.json>");
    return 2;
  }
  const evidence = buildEvidence({
    ...readRunContext(process.env),
    bunVersion: Bun.version,
    ...readWorkspaceFiles(process.cwd())
  });
  const problems = validateEvidence(evidence);
  if (problems.length > 0) {
    console.error(`ci-evidence: invalid document: ${problems.join("; ")}`);
    return 1;
  }
  writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(
    `ci-evidence: ${evidence.verdict} for ${evidence.commit.sha} (${evidence.jobs.length} jobs) -> ${out}`
  );
  // Exit 0 even when the verdict is failed: the failing job already failed the
  // run, and the evidence of a failure must still be uploaded.
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
