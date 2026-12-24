/**
 * commit-range.ts: prints the `git log` options that select the commits of the
 * GitHub event, for the secret scanners in `.github/workflows/keamanan.yml`.
 *
 *   rentang="$(bun tools/ci/secrets/commit-range.ts)"
 *
 * It first runs `git log` with these options itself, and any message from git
 * is an error. gitleaks 8.30.1 also runs `git log`, but it reports "no leaks
 * found" and exits 0 when git fails, and it skips commits when git writes a
 * warning, for example about a mistake in `.gitattributes`.
 *
 * Exit: 0 with the options on stdout, or 1 with the reason on stderr.
 */
import { readFileSync } from "node:fs";

interface GitHubEvent {
  before?: string;
  pull_request?: { base: { sha: string }; head: { sha: string } };
}

/**
 * A range of commits, never the whole history (ADR-0173). `git log` shows
 * nothing for a merge commit by default: `--remerge-diff` shows what the merge
 * commit itself changed, and `-m` shows everything that it brought in.
 */
function commitRange(event: GitHubEvent, sha: string): string[] {
  const { before, pull_request: pull } = event;

  if (pull) return ["--remerge-diff", `${pull.base.sha}..${pull.head.sha}`];
  // The first push of a branch has only zeros here, a manual run has nothing.
  if (before && !/^0+$/.test(before))
    return ["--remerge-diff", `${before}..${sha}`];

  return ["-m", "-1", sha];
}

const { GITHUB_EVENT_PATH, GITHUB_SHA } = process.env;
const range = commitRange(
  JSON.parse(readFileSync(GITHUB_EVENT_PATH!, "utf8")) as GitHubEvent,
  GITHUB_SHA!
);
// Without `--no-renames`, a commit that moves many files gives a warning that
// gitleaks knows and ignores.
const git = Bun.spawnSync(
  ["git", "log", "-p", "-U0", "--no-renames", ...range],
  { stdout: "ignore", stderr: "pipe" }
);
const message = git.stderr.toString().trim();

if (git.exitCode !== 0 || message !== "") {
  console.error(
    `commit-range: a scan of "${range.join(" ")}" would miss commits, because git writes:\n${message}`
  );
  process.exit(1);
}

console.log(range.join(" "));
