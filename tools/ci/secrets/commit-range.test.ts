/**
 * The secret scanners of `.github/workflows/keamanan.yml` read every commit of
 * the event, or their step fails.
 *
 * gitleaks runs `git log` itself. When git cannot read the commits, gitleaks
 * still reports "no leaks found" and exits 0. When git only writes a warning,
 * for example about a mistake in `.gitattributes`, gitleaks skips commits and
 * says nothing about it. Both look exactly like a clean scan.
 *
 * So the real scripts of the steps run here, in a throwaway repository. Only
 * the downloads are replaced: the stand-in for a scanner prints what `git log`
 * shows for the options that it gets, and exits 0 whatever git does.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

// Every case starts git and Bun a few times.
setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "../../..");
const SCRIPT = "tools/ci/secrets/commit-range.ts";

type Step = { run?: string };

const workflow = parse(
  readFileSync(join(ROOT, ".github/workflows/keamanan.yml"), "utf8")
) as {
  concurrency: { group: string };
  jobs: Record<string, { steps: Step[] }>;
};
const stepOf = (job: string, text: string): Step =>
  workflow.jobs[job]!.steps.find((step) => step.run?.includes(text))!;

const dir = mkdtempSync(join(tmpdir(), "commit-range-"));
const bin = join(dir, "bin");
const repo = join(dir, "repo");
const eventFile = join(dir, "event.json");
// Nothing else from the environment: inside a git hook, `GIT_DIR` would send the
// commits below to the real repository.
const baseEnv = {
  PATH: `${bin}:${process.env.PATH}`,
  TMPDIR: dir,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null"
};

function git(...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  const result = Bun.spawnSync(["git", ...identity, ...args], {
    cwd: repo,
    env: baseEnv
  });

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }

  return result.stdout.toString().trim();
}

/** Commits one file, named after what the scanner should find in it. */
function commit(name: string, rest = ""): string {
  writeFileSync(join(repo, name), `content of ${name}\n${rest}`);
  git("add", name);
  git("commit", "-qm", name);

  return git("rev-parse", "HEAD");
}

type GitHubEvent = { sha: string; payload: object };

/** Runs the script of a step the way GitHub does, and says what was scanned. */
function run(step: Step, { sha, payload }: GitHubEvent) {
  writeFileSync(eventFile, JSON.stringify(payload));

  const result = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
    cwd: repo,
    env: {
      ...baseEnv,
      GITLEAKS_VERSION: "0",
      GITLEAKS_SHA256: "0",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_SHA: sha
    }
  });
  const output = `${result.stdout}${result.stderr}`;

  return {
    passed: result.exitCode === 0,
    scannerStarted: output.includes("scanner started"),
    scanned: ["old", "feature", "other", "in-merge", "with-nul"].filter(
      (file) => output.includes(`+content of ${file}\n`)
    ),
    output
  };
}

let feature: string;
let base: string;
let head: string;
let merged: string;
let octopus: string;
let withNul: string;

beforeAll(() => {
  mkdirSync(bin);
  mkdirSync(join(repo, "tools/ci/secrets"), { recursive: true });

  const stub = (name: string, body: string): void =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  stub("curl", "exit 0");
  stub("sha256sum", "cat > /dev/null");
  stub("tar", `cp "${bin}/scanner" "$4/gitleaks"`);
  stub(
    "scanner",
    'echo "scanner started"\nfor a; do case "$a" in --log-opts=*) git log -p -U0 ${a#--log-opts=} || true ;; esac; done'
  );
  // The pilot downloads its scanner in this script, so the stand-in is a script.
  writeFileSync(
    join(repo, "tools/ci/secrets/betterleaks-pilot.ts"),
    'Bun.spawnSync(["scanner", `--log-opts=${process.argv[3]}`], { stdout: "inherit", stderr: "inherit" });\n'
  );
  cpSync(join(ROOT, SCRIPT), join(repo, SCRIPT));

  git("init", "-q", "-b", "main");
  commit("old");
  git("switch", "-qc", "topic");
  feature = commit("feature");
  git("switch", "-q", "main");
  base = commit("other");
  git("switch", "-q", "topic");
  git("merge", "-q", "--no-ff", "--no-commit", "main");
  // A merge commit with a file that neither parent has.
  head = commit("in-merge");
  git("switch", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merged", "topic");
  merged = git("rev-parse", "HEAD");
  for (const name of ["one", "two"]) {
    git("switch", "-qc", name, merged);
    commit(name);
  }
  git("switch", "-qc", "octopus", merged);
  git("merge", "-q", "--no-ff", "-m", "octopus", "one", "two");
  octopus = git("rev-parse", "HEAD");
  git("switch", "-qc", "nul", merged);
  withNul = commit("with-nul", "\0");
  git("switch", "-q", "main");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pullRequest = (from: string, to: string): GitHubEvent => ({
  sha: merged,
  payload: { pull_request: { base: { sha: from }, head: { sha: to } } }
});
const push = (before: string, after: string): GitHubEvent => ({
  sha: after,
  payload: { before, after }
});

describe.each([
  ["gitleaks, the required check", stepOf("keamanan", "gitleaks_")],
  ["the pilot scanner", stepOf("pilot-betterleaks", "betterleaks-pilot.ts")]
])("%s", (_, step) => {
  test("the step has no setting that could hide its failure", () => {
    expect(Object.keys(step)).toEqual(["name", "run"]);
  });

  test("a pull request: its own commits, and what its merge commits add", () => {
    expect(run(step, pullRequest(base, head))).toMatchObject({
      passed: true,
      scanned: ["feature", "in-merge"]
    });
  });

  test("a push: the pushed commits, and what their merge commits add", () => {
    expect(run(step, push(base, merged))).toMatchObject({
      passed: true,
      scanned: ["feature", "in-merge"]
    });
  });

  test("a manual run: all that the newest commit brought in, also a merge", () => {
    expect(run(step, { sha: merged, payload: {} })).toMatchObject({
      passed: true,
      scanned: ["feature", "in-merge"]
    });
  });

  test("the first push of a branch: its newest commit", () => {
    expect(run(step, push("0".repeat(40), feature))).toMatchObject({
      passed: true,
      scanned: ["feature"]
    });
  });

  test("a file that git takes for binary, here because of one NUL byte", () => {
    expect(run(step, push(merged, withNul))).toMatchObject({
      passed: true,
      scanned: ["with-nul"]
    });
  });

  test("a merge of three branches ends the step, because git does not show it", () => {
    expect(run(step, push(merged, octopus))).toMatchObject({
      passed: false,
      scannerStarted: false
    });
  });

  test("commits that git cannot read end the step", () => {
    const gone = "1".repeat(40);

    for (const event of [pullRequest(base, gone), push(gone, merged)]) {
      expect(run(step, event)).toMatchObject({
        passed: false,
        scannerStarted: false
      });
    }
  });

  test("a warning from git ends the step, and the log shows it", () => {
    writeFileSync(join(repo, ".gitattributes"), "*.txt wrong@name\n");

    try {
      const result = run(step, pullRequest(base, head));

      expect(result).toMatchObject({ passed: false, scannerStarted: false });
      expect(result.output).toContain("wrong@name is not a valid attribute");
    } finally {
      rmSync(join(repo, ".gitattributes"));
    }
  });
});

test("a push keeps its own run, because a run scans only the commits of its own push", () => {
  expect(workflow.concurrency.group).toContain(
    "github.event_name == 'pull_request' && github.ref || github.run_id"
  );
});
