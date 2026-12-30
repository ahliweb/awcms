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
 * incomplete or unreadable, 3 stale.
 *
 * This is not a merge gate. The document is written by the code of the commit it
 * describes, so a pull request that changes the evidence script can write what it
 * likes. The required checks and the ruleset decide about merging.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** The verdict for `sha`; a document of another run than `run` is INVALID. */
export function judgeEvidence(
  doc: unknown,
  sha: string,
  run: HostedRun | null
): EvidenceVerdict {
  const verdict = verifyEvidenceForSha(doc, sha);

  if (verdict === "INVALID" || run === null) return verdict;

  const claimed = (doc as CiEvidence).run;

  return claimed.id === String(run.id) &&
    claimed.attempt === String(run.run_attempt) &&
    claimed.repository === run.repository.full_name
    ? verdict
    : "INVALID";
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
        : "  the document names another run than the one it was read from"
    );
  } else if (verdict === "STALE") {
    console.log(`  the document describes ${(doc as CiEvidence).commit.sha}`);
  } else if (verdict !== "NOT_RUN") {
    for (const job of (doc as CiEvidence).jobs) {
      console.log(`  ${job.verdict.padEnd(8)} ${job.id} (${job.result})`);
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
    return 2;
  }

  try {
    const sha = options.sha ?? run(["git", "rev-parse", "HEAD"]).trim();

    if (options.file !== null) {
      const doc: unknown = JSON.parse(readFileSync(options.file, "utf8"));

      return report(judgeEvidence(doc, sha, null), sha, doc);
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
      ` (run ${hosted.run.id}, attempt ${hosted.run.run_attempt})`
    );
  } catch (error) {
    // An expired artifact, no `gh`, no network, a broken file: nothing is known,
    // so nothing is verified.
    console.error(
      `ci-evidence-verify: could not read the evidence: ${error instanceof Error ? error.message : String(error)}`
    );
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
