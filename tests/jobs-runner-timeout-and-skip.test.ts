/**
 * Hard time limit, skip trace and last-success stamp of the job runner
 * (Issue #2002).
 *
 * Every cron line wraps `run-job.sh` in `flock -n`, and no run had a time limit,
 * so one hung job held its lock forever and every later tick was skipped without
 * a word. These tests execute the REAL `ops/run-job.sh`, the REAL generated cron
 * line (through `sh -c`, with the real `flock`) and the REAL
 * `ops/synthetic-check.sh`. Only `docker` and `curl` are fakes, placed first on
 * `PATH`, and the environment of every child is deliberately bare (PATH, HOME and
 * what the case sets) so nothing inherited can reach a real daemon or network.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { FLOCK_SKIP_EXIT, renderJobLine } from "../scripts/jobs-crontab";
import { minimumIntervalSeconds } from "../scripts/lib/jobs-cron-interval";

const JOB = "email:dispatch";
const STAMP = "email-dispatch.last-success";

/**
 * Answers the image / app / checksum probes truthfully. The job container itself
 * (`docker run ... --env-file`) behaves as `FAKE_JOB` says, and every invocation
 * is appended to `$FAKE_CALLS`.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "$FAKE_CALLS"
case "$1" in
  image) exit 0 ;;
  ps) echo fake-app-container ;;
  rm) exit 0 ;;
  inspect)
    case "$*" in
      *Config.Env*) printf 'APP_URL=https://example.test\\nDATABASE_URL=postgres://app:app@db/awcms\\n' ;;
      *) echo fake-container-id ;;
    esac
    ;;
  run)
    if printf '%s ' "$@" | grep -q -- '--env-file'; then
      case "$(cat "$FAKE_JOB_FILE")" in
        hang) exec sleep 60 ;;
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
  ops: string;
  bin: string;
  state: string;
  calls: string;
  jobFile: string;
  env: Record<string, string>;
};

function sandbox(job: "ok" | "fail" | "hang"): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), "run-job-timeout-"));
  const ops = path.join(dir, "ops");
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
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
  writeFileSync(calls, "");
  writeFileSync(jobFile, job);
  writeFileSync(path.join(bin, "docker"), FAKE_DOCKER);
  chmodSync(path.join(bin, "docker"), 0o755);

  return {
    dir,
    ops,
    bin,
    state,
    calls,
    jobFile,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      AWCMS_JOBS_IMAGE: "fake:image",
      AWCMS_JOBS_DATA_DIR: path.join(dir, "data"),
      AWCMS_JOB_STATE: state,
      FAKE_OPS: ops,
      FAKE_CALLS: calls,
      FAKE_JOB_FILE: jobFile
    }
  };
}

function runJob(
  box: Sandbox,
  extraEnv: Record<string, string> = {},
  job = JOB
): { exitCode: number; stdout: string; stderr: string; seconds: number } {
  const started = Date.now();
  const proc = Bun.spawnSync(["bash", path.join(box.ops, "run-job.sh"), job], {
    env: { ...box.env, ...extraEnv }
  });
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    seconds: (Date.now() - started) / 1000
  };
}

function cleanup(box: Sandbox): void {
  rmSync(box.dir, { recursive: true, force: true });
}

describe("run-job.sh hard time limit", () => {
  test("a hung job is stopped at the limit, its container removed, and no success is stamped", () => {
    const box = sandbox("hang");
    try {
      const r = runJob(box, { AWCMS_JOB_MAX_SECONDS: "1" });
      expect(r.exitCode).toBe(124);
      expect(r.seconds).toBeLessThan(20);
      expect(r.stderr).toContain("TIMEOUT");
      const calls = readFileSync(box.calls, "utf8");
      expect(calls).toMatch(/^rm -f awcms-job-email-dispatch-\d+-\d+$/m);
      expect(existsSync(path.join(box.state, STAMP))).toBe(false);
    } finally {
      cleanup(box);
    }
  }, 30_000);

  test("the container is named, and the name is the one that is removed", () => {
    const box = sandbox("hang");
    try {
      runJob(box, { AWCMS_JOB_MAX_SECONDS: "1" });
      const calls = readFileSync(box.calls, "utf8");
      const named = calls.match(/^run --rm --name (\S+) /m);
      expect(named).not.toBeNull();
      expect(calls).toContain(`rm -f ${named?.[1]}`);
    } finally {
      cleanup(box);
    }
  }, 30_000);

  test("the limit defaults to twice the interval the crontab line passes, with a floor", () => {
    const box = sandbox("ok");
    try {
      const long = runJob(box, { AWCMS_JOB_INTERVAL_SECONDS: "1000" });
      expect(long.stdout).toContain("limit=2000s");
      const minutely = runJob(box, { AWCMS_JOB_INTERVAL_SECONDS: "60" });
      expect(minutely.stdout).toContain("limit=300s");
      const floorMoved = runJob(box, {
        AWCMS_JOB_INTERVAL_SECONDS: "60",
        AWCMS_JOB_MIN_MAX_SECONDS: "100"
      });
      expect(floorMoved.stdout).toContain("limit=120s");
    } finally {
      cleanup(box);
    }
  });

  test("AWCMS_JOB_MAX_SECONDS wins, even under the floor, and garbage is ignored", () => {
    const box = sandbox("ok");
    try {
      const explicit = runJob(box, {
        AWCMS_JOB_INTERVAL_SECONDS: "1000",
        AWCMS_JOB_MAX_SECONDS: "45"
      });
      expect(explicit.stdout).toContain("limit=45s");
      const garbage = runJob(box, {
        AWCMS_JOB_INTERVAL_SECONDS: "1000",
        AWCMS_JOB_MAX_SECONDS: "soon"
      });
      expect(garbage.stdout).toContain("limit=2000s");
      expect(garbage.stderr).toContain("not a positive integer");
    } finally {
      cleanup(box);
    }
  });

  test("by hand, with no scheduler around it, the runner still works and has a limit", () => {
    const box = sandbox("ok");
    try {
      const r = runJob(box);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain("limit=21600s");
    } finally {
      cleanup(box);
    }
  });
});

describe("run-job.sh last-success stamp", () => {
  test("a success stamps `<epoch> <interval>` outside the container's data mount", () => {
    const box = sandbox("ok");
    try {
      const before = Math.floor(Date.now() / 1000);
      const r = runJob(box, { AWCMS_JOB_INTERVAL_SECONDS: "120" });
      expect(r.exitCode).toBe(0);
      const [epoch, interval] = readFileSync(
        path.join(box.state, STAMP),
        "utf8"
      )
        .trim()
        .split(" ");
      expect(Number(epoch)).toBeGreaterThanOrEqual(before);
      expect(interval).toBe("120");
      expect(box.state.startsWith(path.join(box.dir, "data"))).toBe(false);
    } finally {
      cleanup(box);
    }
  });

  test("a failing job does not refresh the stamp of an earlier success", () => {
    const box = sandbox("ok");
    try {
      runJob(box, { AWCMS_JOB_INTERVAL_SECONDS: "120" });
      const stamp = path.join(box.state, STAMP);
      writeFileSync(stamp, "1000 120\n");
      writeFileSync(box.jobFile, "fail");
      const r = runJob(box, { AWCMS_JOB_INTERVAL_SECONDS: "120" });
      expect(r.exitCode).toBe(3);
      expect(readFileSync(stamp, "utf8")).toBe("1000 120\n");
    } finally {
      cleanup(box);
    }
  });

  test("an unwritable state directory does not fail a job that succeeded", () => {
    const box = sandbox("ok");
    try {
      writeFileSync(path.join(box.dir, "blocker"), "a file, not a directory");
      const r = runJob(box, {
        AWCMS_JOB_STATE: path.join(box.dir, "blocker", "state")
      });
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("will not be recorded");
    } finally {
      cleanup(box);
    }
  });
});

describe("the generated cron line", () => {
  /** Runs one rendered line exactly as cron would: through `sh -c`. */
  function runLine(
    box: Sandbox,
    runner: string,
    extraEnv: Record<string, string> = {}
  ): { exitCode: number; log: string } {
    const locks = path.join(box.dir, "locks");
    const logs = path.join(box.dir, "logs");
    mkdirSync(locks, { recursive: true });
    mkdirSync(logs, { recursive: true });
    const line = renderJobLine("*/2 * * * *", JOB).replace(
      /^\*\/2 \* \* \* \* /,
      ""
    );
    const proc = Bun.spawnSync(["sh", "-c", line], {
      env: {
        ...box.env,
        AWCMS_RUN_JOB: runner,
        AWCMS_JOB_LOG: logs,
        AWCMS_LOCK: locks,
        ...extraEnv
      }
    });
    const logFile = path.join(logs, "email-dispatch.log");
    return {
      exitCode: proc.exitCode ?? -1,
      log: existsSync(logFile) ? readFileSync(logFile, "utf8") : ""
    };
  }

  function holdLock(box: Sandbox): { release: () => void } {
    const locks = path.join(box.dir, "locks");
    mkdirSync(locks, { recursive: true });
    const holder = Bun.spawn(
      ["flock", "-n", path.join(locks, "email-dispatch.lock"), "sleep", "30"],
      { env: { PATH: process.env.PATH ?? "" } }
    );
    Bun.sleepSync(300);
    return { release: () => holder.kill() };
  }

  test("a held lock leaves a timestamped SKIPPED line in the job's own log", () => {
    const box = sandbox("ok");
    const lock = holdLock(box);
    try {
      const r = runLine(box, path.join(box.ops, "run-job.sh"));
      expect(r.log).toMatch(
        /^\d{4}-\d\d-\d\dT[\d:]+[+-]\d\d:\d\d run-job: SKIPPED email:dispatch: the previous run still holds the lock$/m
      );
      expect(r.exitCode).toBe(0);
      expect(readFileSync(box.calls, "utf8")).toBe("");
    } finally {
      lock.release();
      cleanup(box);
    }
  });

  test("a job that itself exits 1 is a failure, not a skip", () => {
    const box = sandbox("ok");
    try {
      const failing = path.join(box.dir, "failing.sh");
      writeFileSync(failing, "#!/bin/sh\necho job-ran\nexit 1\n");
      chmodSync(failing, 0o755);
      const r = runLine(box, failing);
      expect(r.exitCode).toBe(1);
      expect(r.log).toContain("job-ran");
      expect(r.log).not.toContain("SKIPPED");
    } finally {
      cleanup(box);
    }
  });

  test("a hung job is stopped, its lock is released, and the next tick runs", () => {
    const box = sandbox("hang");
    const runner = path.join(box.ops, "run-job.sh");
    try {
      const first = runLine(box, runner, { AWCMS_JOB_MAX_SECONDS: "1" });
      expect(first.exitCode).toBe(124);
      expect(first.log).not.toContain("SKIPPED");

      writeFileSync(box.jobFile, "ok");
      const second = runLine(box, runner, { AWCMS_JOB_MAX_SECONDS: "1" });
      expect(second.exitCode).toBe(0);
      expect(second.log).not.toContain("SKIPPED");
      expect(existsSync(path.join(box.state, STAMP))).toBe(true);
    } finally {
      cleanup(box);
    }
  }, 40_000);

  test("every active line carries the interval and the distinct skip code, and review lines stay commented", () => {
    const crontab = readFileSync("ops/awcms-jobs.crontab", "utf8").split("\n");
    const active = crontab.filter(
      (l) => /^[0-9*]/.test(l) && l.includes("flock")
    );
    expect(active.length).toBeGreaterThan(0);
    for (const line of active) {
      expect(line).not.toContain("%"); // cron turns an unescaped % into a newline
      expect(line).toMatch(/ AWCMS_JOB_INTERVAL_SECONDS=\d+ /);
      expect(line).toContain(`flock -n -E ${FLOCK_SKIP_EXIT} `);
      expect(line).toContain("SKIPPED");
    }
    const review = crontab.filter(
      (l) => /^# [0-9*]/.test(l) && l.includes("flock")
    );
    expect(review.length).toBeGreaterThan(0);
    for (const line of review) {
      expect(line).toContain(`flock -n -E ${FLOCK_SKIP_EXIT} `);
    }
    expect(crontab.some((l) => /^[0-9*].*flock -n \$AWCMS_LOCK/.test(l))).toBe(
      false
    );
  });
});

describe("minimumIntervalSeconds", () => {
  test.each([
    ["* * * * *", 60],
    ["*/2 * * * *", 120],
    ["1-59/5 * * * *", 300],
    ["17 * * * *", 3600],
    ["45 3 * * *", 86_400],
    ["0 2,14 * * *", 43_200],
    ["0 1,2 * * *", 3600]
  ])("%s -> %i seconds", (expression, seconds) => {
    expect(minimumIntervalSeconds(expression)).toBe(seconds);
  });
});

describe("synthetic-check.sh job freshness", () => {
  function synthetic(stamps: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), "synthetic-jobs-"));
    try {
      const bin = path.join(dir, "bin");
      const state = path.join(dir, "state");
      mkdirSync(bin);
      mkdirSync(state);
      writeFileSync(path.join(bin, "curl"), "#!/bin/sh\nexit 1\n");
      chmodSync(path.join(bin, "curl"), 0o755);
      for (const [name, content] of Object.entries(stamps)) {
        writeFileSync(path.join(state, `${name}.last-success`), content);
      }
      const proc = Bun.spawnSync(["bash", "ops/synthetic-check.sh"], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: dir,
          AWCMS_BASE_URL: "https://probe.invalid",
          AWCMS_SYNTHETIC_STATE: path.join(dir, "synthetic-state"),
          AWCMS_JOB_STATE: state
        }
      });
      return proc.stdout.toString();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const now = (): number => Math.floor(Date.now() / 1000);

  test("a job older than three intervals fails, naming the job and its age", () => {
    const out = synthetic({ "email-dispatch": `${now() - 1000} 120\n` });
    expect(out).toMatch(
      /FAIL job email-dispatch: last success \d+s ago, more than 3 intervals of 120s/
    );
  });

  test("a fresh job is reported ok with its age", () => {
    const out = synthetic({ "email-dispatch": `${now() - 100} 120\n` });
    expect(out).toMatch(/ok {3}job email-dispatch: last success \d+s ago/);
    expect(out).not.toContain("FAIL job");
  });

  test("a stamp without an interval reports an age and never alarms", () => {
    const out = synthetic({ "manual-job": `${now() - 999_999} 0\n` });
    expect(out).toMatch(/ok {3}job manual-job: last success \d+s ago/);
    expect(out).not.toContain("FAIL job");
  });

  test("a garbled stamp is a failure, not a pass", () => {
    const out = synthetic({ broken: "not-a-number\n" });
    expect(out).toContain("FAIL job broken: unreadable last-success stamp");
  });
});
