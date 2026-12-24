/**
 * commit-range.ts: prints the `git log` options that select the commits of the
 * GitHub event, for the secret scanners in `.github/workflows/keamanan.yml`.
 *
 *   rentang="$(bun tools/ci/secrets/commit-range.ts)"
 *
 * It fails when a scanner would miss commits. gitleaks 8.30.1 runs `git log`
 * itself, but it reports "no leaks found" and exits 0 when git fails, and it
 * skips commits when git writes a warning, for example about a mistake in
 * `.gitattributes`. So the same `git log` runs here first, and any message from
 * git is an error.
 *
 * Exit: 0 with the options on stdout, or 1 with the reason on stderr.
 */
import { readFileSync } from "node:fs";

interface GitHubEvent {
  before?: string;
  pull_request?: { base: { sha: string }; head: { sha: string } };
}

const { GITHUB_EVENT_PATH, GITHUB_SHA } = process.env;
const { before, pull_request: pull } = JSON.parse(
  readFileSync(GITHUB_EVENT_PATH!, "utf8")
) as GitHubEvent;

// A range of commits, never the whole history (ADR-0173). The first push of a
// branch has only zeros in `before`, and a manual run has no `before`: then only
// the newest commit is scanned.
let range: string | undefined;
if (pull) range = `${pull.base.sha}..${pull.head.sha}`;
else if (before && !/^0+$/.test(before)) range = `${before}..${GITHUB_SHA}`;

// Without `--text`, git shows no content of a file that it takes for binary: one
// NUL byte is enough. Without the other options it shows nothing for a merge
// commit. `--remerge-diff` shows what the merge commit itself changed, and `-m`
// shows all that it brought in.
const options = [
  "--text",
  ...(range ? ["--remerge-diff", range] : ["-m", "-1", GITHUB_SHA!])
];

function reasonToFail(): string {
  // Without `--no-renames`, a commit that moves many files gives a warning that
  // gitleaks knows and ignores.
  const log = Bun.spawnSync(
    ["git", "log", "-p", "-U0", "--no-renames", ...options],
    { stdout: "ignore", stderr: "pipe" }
  );

  if (log.exitCode !== 0 || log.stderr.length > 0) {
    return `git log ended with exit ${log.exitCode} and wrote:\n${log.stderr}`;
  }
  if (!range) return "";

  const merges = Bun.spawnSync(["git", "rev-list", "--min-parents=3", range]);

  return merges.stdout.length > 0
    ? `git does not show what a merge of three or more branches changed:\n${merges.stdout}`
    : "";
}

const reason = reasonToFail();

if (reason) {
  console.error(
    `commit-range: a scan of "${options.join(" ")}" would miss commits:\n${reason}`
  );
  process.exit(1);
}

console.log(options.join(" "));
