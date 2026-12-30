/**
 * ci-evidence-verify.ts - reads the evidence that hosted CI uploaded for one
 * commit and says whether it still describes that commit (Issue #2056).
 *
 *   bun run ci:evidence:verify                       # HEAD, artifact from GitHub
 *   bun run ci:evidence:verify --sha <full sha>
 *   bun run ci:evidence:verify --sha <full sha> --file ci-evidence.json
 *
 * Without `--file` it needs the `gh` CLI, signed in. It only reads: the CI run of
 * the commit, then its artifact, into a temporary directory that it removes.
 *
 * Exit codes follow `ci:local`: 0 verified, 1 failed or invalid, 2 not run,
 * incomplete or unreadable, 3 stale, 64 usage error.
 *
 * What it does not prove:
 * - With `--file` no run is asked: a file that somebody wrote by hand passes.
 * - The run of a pull request tests the merge of the commit with `main` as it was
 *   then. A later change of `main` is not `STALE`.
 * - Only the CI run with the highest id counts, not an older one that ran again.
 * - It is not a merge gate. The document is written by the code of the commit it
 *   describes. The required checks and the ruleset decide about merging.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import {
  validateEvidence,
  verifyEvidenceForSha,
  type CiEvidence,
  type SharedVerdict
} from "./ci-evidence";

const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const SHA = /^[0-9a-f]{40}$/;

/** What the check needs of a run in the GitHub REST answer. */
export type HostedRun = {
  id: number;
  run_attempt: number;
  path: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  repository: { full_name: string };
};

export type EvidenceVerdict = SharedVerdict | "NOT_RUN";

export const EXIT_CODES: Record<EvidenceVerdict, number> = {
  verified: 0,
  failed: 1,
  INVALID: 1,
  incomplete: 2,
  NOT_RUN: 2,
  STALE: 3
};

/** The newest CI run of the commit, or null. An older run is never a fallback. */
export function selectCiRun(
  runs: readonly HostedRun[],
  sha: string
): HostedRun | null {
  return runs
    .filter((run) => run.path === CI_WORKFLOW_PATH && run.head_sha === sha)
    .reduce<HostedRun | null>(
      (newest, run) => (newest === null || run.id > newest.id ? run : newest),
      null
    );
}

export function artifactName(
  run: Pick<HostedRun, "id" | "run_attempt">
): string {
  return `ci-evidence-${run.id}-${run.run_attempt}`;
}

/**
 * The verdict for `sha`. A document of another run than `run` is INVALID. The
 * conclusion of the run comes from GitHub and not from the document: a run can fail
 * after the document was uploaded, or in a job that the document does not know.
 */
export function judgeEvidence(
  doc: unknown,
  sha: string,
  run: HostedRun | null
): EvidenceVerdict {
  const verdict = verifyEvidenceForSha(doc, sha);

  if (verdict === "INVALID" || run === null) return verdict;

  const claimed = (doc as CiEvidence).run;

  if (
    claimed.id !== String(run.id) ||
    claimed.attempt !== String(run.run_attempt) ||
    claimed.repository !== run.repository.full_name
  ) {
    return "INVALID";
  }

  if (verdict !== "verified" || run.conclusion === "success") return verdict;

  return run.conclusion === "failure" ? "failed" : "incomplete";
}

export type Options = { sha: string | null; file: string | null };

/** Null: not understood. An unknown or repeated argument is refused. */
export function parseArguments(argv: readonly string[]): Options | null {
  const options: Options = { sha: null, file: null };

  for (let index = 0; index < argv.length; index += 2) {
    const value = argv[index + 1];

    if (!value || value.startsWith("--")) return null;

    if (
      argv[index] === "--sha" &&
      options.sha === null &&
      SHA.test(value.toLowerCase())
    ) {
      options.sha = value.toLowerCase();
    } else if (argv[index] === "--file" && options.file === null) {
      options.file = value;
    } else {
      return null;
    }
  }

  return options;
}

function run(command: string[]): string {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });

  if (result.exitCode !== 0) {
    throw new Error(
      `${command.slice(0, 3).join(" ")} failed: ${result.stderr.toString().trim()}`
    );
  }

  return result.stdout.toString();
}

function readHosted(sha: string): { run: HostedRun | null; doc: unknown } {
  const answer = JSON.parse(
    run([
      "gh",
      "api",
      `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`
    ])
  ) as { workflow_runs: HostedRun[] };
  const hosted = selectCiRun(answer.workflow_runs, sha);

  if (hosted === null || hosted.status !== "completed") {
    return { run: hosted, doc: null };
  }

  const directory = mkdtempSync(join(tmpdir(), "ci-evidence-"));

  try {
    run([
      "gh",
      "run",
      "download",
      String(hosted.id),
      "--name",
      artifactName(hosted),
      "--dir",
      directory
    ]);

    return {
      run: hosted,
      doc: JSON.parse(readFileSync(join(directory, "ci-evidence.json"), "utf8"))
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Text of the document on one line, without control characters. */
const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?");

function report(
  verdict: EvidenceVerdict,
  sha: string,
  doc: unknown,
  detail = ""
): number {
  console.log(`ci-evidence-verify: ${verdict} for ${sha}${detail}`);

  if (verdict === "INVALID") {
    const problems = validateEvidence(doc);

    console.log(
      problems.length > 0
        ? `  ${problems.join("\n  ")}`
        : "  the document names another run, or its verdicts do not follow from its jobs"
    );
  } else if (verdict === "STALE") {
    console.log(`  the document describes ${(doc as CiEvidence).commit.sha}`);
  } else if (verdict !== "NOT_RUN") {
    const { commit, jobs } = doc as CiEvidence;

    console.log(`  ${printable(commit.event)} run of ${printable(commit.ref)}`);

    for (const job of jobs) {
      console.log(
        `  ${job.verdict.padEnd(8)} ${printable(job.id)} (${printable(job.result)})`
      );
    }
  }

  return EXIT_CODES[verdict];
}

function main(argv: string[]): number {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(
      "usage: bun run ci:evidence:verify [--sha <40 hex digits>] [--file <ci-evidence.json>]"
    );
    return 64;
  }

  try {
    const sha = options.sha ?? run(["git", "rev-parse", "HEAD"]).trim();

    if (options.file !== null) {
      const doc: unknown = JSON.parse(readFileSync(options.file, "utf8"));

      return report(
        judgeEvidence(doc, sha, null),
        sha,
        doc,
        " (from a file, the CI run was not checked)"
      );
    }

    const hosted = readHosted(sha);

    if (hosted.run === null || hosted.run.status !== "completed") {
      return report(
        "NOT_RUN",
        sha,
        null,
        hosted.run === null
          ? ": no CI run for this commit"
          : `: CI run ${hosted.run.id} is ${hosted.run.status}`
      );
    }

    return report(
      judgeEvidence(hosted.doc, sha, hosted.run),
      sha,
      hosted.doc,
      ` (run ${hosted.run.id}, attempt ${hosted.run.run_attempt}, concluded ${hosted.run.conclusion})`
    );
  } catch (error) {
    // An expired artifact, no `gh`, no network, a broken file: nothing is known,
    // so nothing is verified.
    console.error(
      `ci-evidence-verify: could not read the evidence: ${safeErrorDetail(error)}`
    );
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
