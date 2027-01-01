/**
 * Hardening of the job containers started by `ops/run-job.sh` (Issue #1997).
 *
 * The job container used to run with Docker's default capabilities, a writable
 * root filesystem and no memory, CPU or process bound, while receiving the
 * database and worker credentials. These tests execute the REAL
 * `ops/run-job.sh` with a fake `docker` first on `PATH` (the same harness shape
 * as `jobs-runner-timeout-and-skip.test.ts`) and assert what the real daemon
 * would have been asked to do. A pure static gate then holds every other
 * `docker run` in `ops/` and `deploy/` to the same flags, or to a written
 * exception.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const JOB = "email:dispatch";

const FAKE_DOCKER = `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "$FAKE_CALLS"
case "$1" in
  image) exit 0 ;;
  ps) echo fake-app-container ;;
  rm) exit 0 ;;
  inspect)
    case "$*" in
      *Config.Env*)
        printf 'APP_URL=https://example.test\\nDATABASE_URL=postgres://app:app@db/awcms\\n'
        if [ -n "\${FAKE_APP_ENV:-}" ]; then printf '%s\\n' "$FAKE_APP_ENV"; fi
        ;;
      *) echo fake-container-id ;;
    esac
    ;;
  run)
    if printf '%s ' "$@" | grep -q -- '--env-file'; then
      case "$(cat "$FAKE_JOB_FILE")" in
        oom) exit 137 ;;
        fail) exit 3 ;;
        *) exit 0 ;;
      esac
    fi
    shift
    while [ $# -gt 0 ] && [ "$1" != "sha256sum" ]; do shift; done
    shift
    for p in "$@"; do sha256sum "$FAKE_OPS/$(basename "$p")" | awk -v p="$p" '{print $1 "  " p}'; done
    ;;
esac
`;

type Sandbox = {
  dir: string;
  data: string;
  calls: string;
  env: Record<string, string>;
};

function sandbox(job: "ok" | "oom" = "ok"): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), "run-job-hardening-"));
  const ops = path.join(dir, "ops");
  const bin = path.join(dir, "bin");
  mkdirSync(ops);
  mkdirSync(bin);
  for (const f of [
    "run-job.sh",
    "awcms-jobs.env-global",
    "awcms-jobs.env-scoped"
  ]) {
    copyFileSync(path.join("ops", f), path.join(ops, f));
  }
  const calls = path.join(dir, "calls.txt");
  const jobFile = path.join(dir, "job-behaviour.txt");
  const data = path.join(dir, "data");
  writeFileSync(calls, "");
  writeFileSync(jobFile, job);
  writeFileSync(path.join(bin, "docker"), FAKE_DOCKER);
  chmodSync(path.join(bin, "docker"), 0o755);
  return {
    dir,
    data,
    calls,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      AWCMS_JOBS_IMAGE: "fake:image",
      AWCMS_JOBS_DATA_DIR: data,
      AWCMS_JOB_STATE: path.join(dir, "state"),
      FAKE_OPS: ops,
      FAKE_CALLS: calls,
      FAKE_JOB_FILE: jobFile
    }
  };
}

function run(
  box: Sandbox,
  extraEnv: Record<string, string> = {},
  job = JOB
): { exitCode: number; stderr: string } {
  const proc = Bun.spawnSync(
    ["bash", path.join(box.dir, "ops", "run-job.sh"), job],
    { env: { ...box.env, ...extraEnv } }
  );
  return {
    exitCode: proc.exitCode ?? -1,
    stderr: proc.stderr.toString()
  };
}

function calls(box: Sandbox): string[] {
  return readFileSync(box.calls, "utf8").split("\n").filter(Boolean);
}

/** The docker invocation that runs the job itself (the only one with `--env-file`). */
function jobRun(box: Sandbox): string {
  const line = calls(box).find(
    (c) => c.startsWith("run ") && c.includes("--env-file")
  );
  if (!line) {
    throw new Error(`no job container was started:\n${calls(box).join("\n")}`);
  }
  return line;
}

function jobStarted(box: Sandbox): boolean {
  return calls(box).some(
    (c) => c.startsWith("run ") && c.includes("--env-file")
  );
}

describe("run-job.sh job container flags", () => {
  test("the job container is started hardened, with the default limits and user", () => {
    const box = sandbox();
    try {
      expect(run(box).exitCode).toBe(0);
      const line = jobRun(box);
      for (const flag of [
        "--read-only",
        "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
        "--cap-drop ALL",
        "--security-opt no-new-privileges",
        "--pids-limit 256",
        "--memory 512m",
        "--cpus 1",
        "--user 1000:1000",
        "-e HOME=/tmp",
        "-e TMPDIR=/tmp"
      ]) {
        expect(line).toContain(flag);
      }
      // The data volume stays the one writable bind mount.
      expect(line).toMatch(/-v \S+\/data:\S+\/var /);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("the image checksum probe is hardened too and keeps no network", () => {
    const box = sandbox();
    try {
      expect(run(box).exitCode).toBe(0);
      const probe = calls(box).find((c) =>
        c.includes("--entrypoint sha256sum")
      );
      expect(probe).toBeDefined();
      for (const flag of [
        "--network none",
        "--read-only",
        "--cap-drop ALL",
        "--security-opt no-new-privileges",
        "--pids-limit 64"
      ]) {
        expect(probe).toContain(flag);
      }
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("global JOB_MEMORY, JOB_CPUS and JOB_USER apply to every job", () => {
    const box = sandbox();
    try {
      expect(
        run(box, { JOB_MEMORY: "256m", JOB_CPUS: "0.5", JOB_USER: "2000:2000" })
          .exitCode
      ).toBe(0);
      const line = jobRun(box);
      expect(line).toContain("--memory 256m");
      expect(line).toContain("--cpus 0.5");
      expect(line).toContain("--user 2000:2000");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("a per-job override beats the global value and touches only that job", () => {
    const env = {
      JOB_MEMORY: "256m",
      JOB_MEMORY_EMAIL_DISPATCH: "2g",
      JOB_CPUS_EMAIL_DISPATCH: "2"
    };
    const mine = sandbox();
    const other = sandbox();
    try {
      expect(run(mine, env).exitCode).toBe(0);
      expect(jobRun(mine)).toContain("--memory 2g");
      expect(jobRun(mine)).toContain("--cpus 2");

      expect(run(other, env, "push:dispatch").exitCode).toBe(0);
      expect(jobRun(other)).toContain("--memory 256m");
      expect(jobRun(other)).toContain("--cpus 1");
    } finally {
      rmSync(mine.dir, { recursive: true, force: true });
      rmSync(other.dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["JOB_MEMORY", "lots"],
    ["JOB_MEMORY", "512mb"],
    ["JOB_MEMORY_EMAIL_DISPATCH", "m512"],
    ["JOB_CPUS", "0"],
    ["JOB_CPUS", "00"],
    ["JOB_CPUS", "0.0"],
    ["JOB_CPUS_EMAIL_DISPATCH", "0"],
    ["JOB_MEMORY", "0"],
    ["JOB_MEMORY", "00"],
    ["JOB_MEMORY", "0m"],
    ["JOB_MEMORY_EMAIL_DISPATCH", "0g"],
    ["JOB_CPUS", "1.2.3"],
    ["JOB_CPUS_EMAIL_DISPATCH", "fast"],
    ["JOB_USER", "root"],
    ["JOB_USER", "0:0"],
    ["JOB_USER", "0"],
    ["JOB_USER", "00"],
    ["JOB_USER", "000:0"],
    ["JOB_USER", "00:1000"],
    ["JOB_USER", "1000:0"],
    ["JOB_USER", "1000:root"],
    ["JOB_USER", "1000:1000:7"],
    ["JOB_USER", "a b"]
  ])(
    "a malformed %s=%s refuses the run before any container starts",
    (name, value) => {
      const box = sandbox();
      try {
        const r = run(box, { [name]: value });
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("refusing");
        expect(calls(box)).toEqual([]);
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    }
  );

  test("an exit 137 well before the time limit is reported as a probable out-of-memory kill", () => {
    const box = sandbox("oom");
    try {
      const r = run(box, { AWCMS_JOB_MAX_SECONDS: "600" });
      expect(r.exitCode).toBe(137);
      expect(r.stderr).toContain("KILLED");
      expect(r.stderr).toContain("JOB_MEMORY_EMAIL_DISPATCH");
      expect(r.stderr).not.toContain("TIMEOUT");
      expect(calls(box).some((c) => /^rm -f awcms-job-/.test(c))).toBe(true);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
});

describe("run-job.sh data directory ownership pre-flight", () => {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const stranger = `${uid + 1}:${gid + 1}`;
  const WRITER = "reporting:exports:dispatch";

  test("a writer job is refused, with the fix, when the user cannot write the volume", () => {
    const box = sandbox();
    try {
      mkdirSync(box.data, { mode: 0o755 });
      const r = run(box, { JOB_USER: stranger }, WRITER);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(`chown -R ${stranger}`);
      expect(jobStarted(box)).toBe(false);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("a symlinked data directory is judged by its target, not the link", () => {
    const box = sandbox();
    try {
      const target = path.join(box.dir, "real-data");
      mkdirSync(target, { mode: 0o755 });
      symlinkSync(target, box.data);
      // An lstat of the link would report the link's owner and mode (0777), and
      // let this through.
      const r = run(box, { JOB_USER: stranger }, WRITER);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("not writable by JOB_USER");
      expect(jobStarted(box)).toBe(false);
      // Owned by the job user through the link: allowed.
      const ok = run(box, { JOB_USER: `${uid}:${gid}` }, WRITER);
      expect(ok.exitCode).toBe(0);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("a job that never writes the volume only warns and still runs", () => {
    const box = sandbox();
    try {
      mkdirSync(box.data, { mode: 0o755 });
      const r = run(box, { JOB_USER: stranger });
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("not writable by JOB_USER");
      expect(jobStarted(box)).toBe(true);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("a writer job runs when the volume is owned by the job user", () => {
    const box = sandbox();
    try {
      mkdirSync(box.data, { mode: 0o755 });
      const r = run(box, { JOB_USER: `${uid}:${gid}` }, WRITER);
      expect(r.exitCode).toBe(0);
      expect(r.stderr).not.toContain("not writable");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
});

describe("run-job.sh archive path pre-flight (Issue #1397)", () => {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const PURGE = "data-lifecycle:archive-purge";

  function attempt(path_: string, job = PURGE) {
    const box = sandbox();
    try {
      const result = run(
        box,
        {
          JOB_USER: `${uid}:${gid}`,
          FAKE_APP_ENV: `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH=${path_}`
        },
        job
      );

      return { ...result, started: jobStarted(box) };
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }

  test.each([
    "/tmp/archive",
    "/home/bun/app/data",
    "archive",
    "./var/../archive",
    "/home/bun/app/var/../../archive"
  ])(
    "the purge is refused for %s, which would not outlive the run",
    (value) => {
      const result = attempt(value);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("refusing to run");
      expect(result.started).toBe(false);
    }
  );

  test.each([
    "./var/data-lifecycle-archive",
    "var/archive",
    "/home/bun/app/var/archive",
    ""
  ])("the purge runs for %j", (value) => {
    const result = attempt(value);

    expect(result.exitCode).toBe(0);
    expect(result.started).toBe(true);
  });

  test("another job only warns", () => {
    const result = attempt("/tmp/archive", "email:dispatch");

    expect(result.exitCode).toBe(0);
    expect(result.started).toBe(true);
  });
});

/**
 * The acceptance gate of Issue #1997, as a pure test over the repository text:
 * every `docker run` in `ops/` and `deploy/` must carry `--cap-drop`, or be one
 * of the exceptions below with its reason. A statement is the line plus its `\`
 * continuations; comments and log text that merely MENTION the command are not
 * statements.
 */
const DOCKER_RUN_EXCEPTIONS: ReadonlyArray<{
  file: string;
  contains: string;
  reason: string;
}> = [
  {
    file: "deploy/cron/awcms.crontab",
    contains: "AWCMS_RUN=",
    reason:
      "hand-applied legacy manifest (not installed by the runner; dependency-freshness only reads its image tags): runs as container root on a bind-mounted source tree owned by the deploy user, so --cap-drop ALL (no DAC_OVERRIDE) would break its writes unless the operator also picks a --user; run-job.sh supersedes it"
  },
  {
    file: "deploy/cron/awcms.crontab",
    contains: "AWCMS_RUN_EMAIL_RING=",
    reason:
      "same hand-applied legacy manifest and the same bind-mount ownership reason as AWCMS_RUN, plus the email-ring env file"
  },
  {
    file: "deploy/cron/awcms.crontab",
    contains: "AWCMS_PGRUN=",
    reason:
      "hand-applied legacy manifest; runs pg_dump as container root writing the root-owned /var/backups/awcms backup volume, so --cap-drop ALL would break the write without a matching --user"
  }
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

function dockerRunStatements(file: string): string[] {
  const lines = readFileSync(file, "utf8").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trimStart();
    if (trimmed.startsWith("#") || /^log\s/.test(trimmed)) {
      continue;
    }
    if (!/\bdocker run\b/.test(lines[i]!)) {
      continue;
    }
    let statement = lines[i]!;
    let j = i;
    while (lines[j]!.trimEnd().endsWith("\\") && j + 1 < lines.length) {
      j++;
      statement += `\n${lines[j]!}`;
    }
    out.push(statement);
  }
  return out;
}

describe("every docker run in ops/ and deploy/ is hardened or a written exception", () => {
  const statements = ["ops", "deploy"]
    .flatMap((d) => files(d))
    .filter((f) => !f.endsWith(".md"))
    .flatMap((file) =>
      dockerRunStatements(file).map((statement) => ({ file, statement }))
    );

  test("the scan sees the runner's own invocations (guards against a blind regex)", () => {
    const runner = statements.filter((s) => s.file === "ops/run-job.sh");
    expect(runner.length).toBeGreaterThanOrEqual(2);
  });

  test("none lacks --cap-drop without a listed exception", () => {
    const unhardened = statements.filter(
      (s) =>
        !s.statement.includes("--cap-drop") &&
        !DOCKER_RUN_EXCEPTIONS.some(
          (e) => e.file === s.file && s.statement.includes(e.contains)
        )
    );
    expect(unhardened.map((s) => `${s.file}: ${s.statement.trim()}`)).toEqual(
      []
    );
  });

  test("every exception is still needed and carries a reason", () => {
    for (const e of DOCKER_RUN_EXCEPTIONS) {
      expect(e.reason.length).toBeGreaterThan(20);
      expect(
        statements.some(
          (s) =>
            s.file === e.file &&
            s.statement.includes(e.contains) &&
            !s.statement.includes("--cap-drop")
        )
      ).toBe(true);
    }
  });

  test("the job run carries the full hardening set and no unbounded default", () => {
    const job = statements.find(
      (s) =>
        s.file === "ops/run-job.sh" && s.statement.includes('bun run "$JOB"')
    );
    expect(job).toBeDefined();
    for (const flag of [
      "--read-only",
      "--tmpfs /tmp",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--pids-limit",
      "--memory",
      "--cpus",
      "--user"
    ]) {
      expect(job!.statement).toContain(flag);
    }
  });
});
