/**
 * The job-only secret file of `ops/run-job.sh` (owner decision of 2026-12-01,
 * ADR-0174 slice S2).
 *
 * `social-publishing:token-exchange` needs the platform Meta app secret and the
 * login of the `awcms_social_token` role. The web container must not hold
 * either (`config:validate` refuses to start with them), and the runner copies a
 * job's secrets from that container, so they come from a 0600 host file read by
 * the runner for that one job.
 *
 * The REAL `run-job.sh` is executed, with a fake `docker` first on PATH inside a
 * temporary directory. The fake answers the image/app/checksum probes truthfully
 * and records the env file the job container would have been given, so what is
 * asserted is what the shipped shell does, not a copy of it.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  JOB_SECRET_FILE,
  jobSecretFileNames,
  renderRunnerSecretFile,
  scopedPairs,
  validateJobSecretFile
} from "../scripts/jobs-env-allowlist";

const JOB = "social-publishing:token-exchange";
// ADR-0174 slice S3: the refresh job has its OWN file and its own list.
const REFRESH_JOB = "social-publishing:token-refresh";
const REKEY_JOB = "channel-accounts:secrets:rekey";
const DB_URL = "postgres://awcms_social_token:sekret-db-pw@db:5432/awcms";
const META = "meta-app-secret-VALUE-123";

const FAKE_DOCKER = `#!/usr/bin/env bash
set -u
case "$1" in
  image) exit 0 ;;
  ps) echo fake-app-container ;;
  inspect)
    case "$*" in
      *Config.Env*) printf 'APP_URL=https://example.test\\nDATABASE_URL=postgres://app:app@db/awcms\\n' ;;
      *) echo fake-container-id ;;
    esac
    ;;
  exec) echo "docker exec must not be used to read the environment" >&2; exit 97 ;;
  run)
    shift
    if [ "\${FAKE_PHASE:-}" != "" ] && printf '%s ' "$@" | grep -q -- '--env-file'; then
      while [ $# -gt 0 ]; do
        if [ "$1" = "--env-file" ]; then cp "$2" "$FAKE_CAPTURE"; fi
        shift
      done
      exit 0
    fi
    # image checksum probe: print the host checksum under the image path
    while [ $# -gt 0 ] && [ "$1" != "sha256sum" ]; do shift; done
    shift
    for p in "$@"; do sha256sum "$FAKE_OPS/$(basename "$p")" | awk -v p="$p" '{print $1 "  " p}'; done
    ;;
esac
`;

type Run = { exitCode: number; stdout: string; stderr: string; env: string };

function setup(): { dir: string; ops: string; secrets: string; bin: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "run-job-secret-"));
  const ops = path.join(dir, "ops");
  const secrets = path.join(dir, "secrets");
  const bin = path.join(dir, "bin");
  mkdirSync(ops);
  mkdirSync(secrets);
  mkdirSync(bin);
  for (const f of [
    "run-job.sh",
    "awcms-jobs.env-global",
    "awcms-jobs.env-scoped"
  ]) {
    copyFileSync(path.join("ops", f), path.join(ops, f));
  }
  writeFileSync(path.join(bin, "docker"), FAKE_DOCKER);
  chmodSync(path.join(bin, "docker"), 0o755);

  return { dir, ops, secrets, bin };
}

async function run(
  job: string,
  secretFile: { content: string; mode?: number } | null,
  opts: { mutate?: (ops: string) => void; fakeUid?: string } = {}
): Promise<Run> {
  const { dir, ops, secrets, bin } = setup();

  try {
    if (opts.mutate) opts.mutate(ops);
    if (opts.fakeUid !== undefined) {
      // The runner's uid is not the file's owner.
      writeFileSync(path.join(bin, "id"), `#!/bin/sh\necho ${opts.fakeUid}\n`);
      chmodSync(path.join(bin, "id"), 0o755);
    }
    if (secretFile !== null) {
      const file = path.join(secrets, `${job}.env`);
      writeFileSync(file, secretFile.content);
      chmodSync(file, secretFile.mode ?? 0o600);
    }
    const capture = path.join(dir, "capture.env");
    const proc = Bun.spawn(["bash", path.join(ops, "run-job.sh"), job], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        AWCMS_JOBS_IMAGE: "fake:image",
        AWCMS_JOB_SECRET_DIR: secrets,
        AWCMS_JOBS_DATA_DIR: path.join(dir, "data"),
        FAKE_OPS: ops,
        FAKE_CAPTURE: capture,
        FAKE_PHASE: "1"
      },
      stdout: "pipe",
      stderr: "pipe"
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    let env = "";
    try {
      env = readFileSync(capture, "utf8");
    } catch {
      env = "";
    }

    return { exitCode, stdout, stderr, env };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VALID = `# job-only\nSOCIAL_TOKEN_DATABASE_URL=${DB_URL}\nSOCIAL_META_APP_SECRET=${META}\n`;

function expectNoLeak(r: Run): void {
  for (const secret of [DB_URL, META, "sekret-db-pw"]) {
    expect(r.stdout).not.toContain(secret);
    expect(r.stderr).not.toContain(secret);
  }
}

describe("job-only secret file: refusals", () => {
  test("a missing file refuses the run and the job never starts", async () => {
    const r = await run(JOB, null);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("missing");
    expect(r.env).toBe("");
  });

  test("a 0644 file refuses, without printing its content", async () => {
    const r = await run(JOB, { content: VALID, mode: 0o644 });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("mode 644");
    expect(r.env).toBe("");
    expectNoLeak(r);
  });

  test("a group-readable 0640 and an executable 0700 file refuse too", async () => {
    for (const mode of [0o640, 0o700]) {
      const r = await run(JOB, { content: VALID, mode });
      expect(r.exitCode).not.toBe(0);
      expect(r.env).toBe("");
    }
  });

  test("a file owned by someone other than the runner's user refuses", async () => {
    const r = await run(JOB, { content: VALID }, { fakeUid: "4242424" });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("not the runner's uid");
    expect(r.env).toBe("");
    expectNoLeak(r);
  });

  test("a symlink refuses", async () => {
    const { dir, ops, secrets, bin } = setup();
    try {
      const real = path.join(dir, "real.env");
      writeFileSync(real, VALID);
      chmodSync(real, 0o600);
      symlinkSync(real, path.join(secrets, `${JOB}.env`));
      const proc = Bun.spawn(["bash", path.join(ops, "run-job.sh"), JOB], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: dir,
          AWCMS_JOBS_IMAGE: "fake:image",
          AWCMS_JOB_SECRET_DIR: secrets,
          AWCMS_JOBS_DATA_DIR: path.join(dir, "data"),
          FAKE_OPS: ops,
          FAKE_CAPTURE: path.join(dir, "cap"),
          FAKE_PHASE: "1"
        },
        stderr: "pipe",
        stdout: "pipe"
      });
      await new Response(proc.stdout).text();
      expect(await proc.exited).not.toBe(0);
      expect(await new Response(proc.stderr).text()).toContain(
        "not a regular file"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a variable outside the job's list refuses (named, value not printed)", async () => {
    const r = await run(JOB, {
      content: `${VALID}WHATSAPP_META_ACCESS_TOKEN=wa-token-VALUE\n`
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("WHATSAPP_META_ACCESS_TOKEN");
    expect(r.stderr).not.toContain("wa-token-VALUE");
    expect(r.env).toBe("");
  });

  test("a shared database login refuses, whichever one", async () => {
    for (const name of [
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "SETUP_DATABASE_URL"
    ]) {
      const r = await run(JOB, {
        content: `${VALID}${name}=postgres://shared:shared-pw@db/awcms\n`
      });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain(name);
      expect(r.stderr).toContain("shared database login");
      expect(r.stderr).not.toContain("shared-pw");
      expect(r.env).toBe("");
    }
  });

  test("a missing or blank required variable refuses", async () => {
    for (const content of [
      `SOCIAL_META_APP_SECRET=${META}\n`,
      `SOCIAL_TOKEN_DATABASE_URL=\nSOCIAL_META_APP_SECRET=${META}\n`
    ]) {
      const r = await run(JOB, { content });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("SOCIAL_TOKEN_DATABASE_URL");
      expect(r.env).toBe("");
      expectNoLeak(r);
    }
  });

  test("a malformed line, a CRLF file and a repeated name refuse without echoing the line", async () => {
    for (const content of [
      `${VALID}this-looks-like-a-bare-secret-xyz\n`,
      VALID.replaceAll("\n", "\r\n"),
      `${VALID}SOCIAL_META_APP_SECRET=${META}-again\n`
    ]) {
      const r = await run(JOB, { content });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).not.toContain("bare-secret-xyz");
      expect(r.env).toBe("");
      expectNoLeak(r);
    }
  });
});

describe("job-only secret file: the valid case", () => {
  test("values reach the job's env file, never stdout or stderr", async () => {
    const r = await run(JOB, {
      content: `${VALID}SOCIAL_META_APP_SECRET_NEXT=next-secret-VALUE\n`
    });
    expect(r.exitCode).toBe(0);
    expect(r.env).toContain(`SOCIAL_TOKEN_DATABASE_URL=${DB_URL}`);
    expect(r.env).toContain(`SOCIAL_META_APP_SECRET=${META}`);
    expect(r.env).toContain("SOCIAL_META_APP_SECRET_NEXT=next-secret-VALUE");
    // the app container's shared login is still withheld (dedicated role)
    expect(r.env).not.toContain("DATABASE_URL=postgres://app:app");
    expectNoLeak(r);
    expect(r.stdout + r.stderr).not.toContain("next-secret-VALUE");
    expect(r.stdout).toContain("values not shown");
  });

  test("a job that is not listed ignores the directory entirely", async () => {
    const r = await run("logs:audit:purge", null);
    expect(r.exitCode).toBe(0);
    expect(r.env).not.toContain("SOCIAL_");
  });
});

describe("job-only secret file: the token refresh job has its own file (ADR-0174 S3)", () => {
  const OWN = `SOCIAL_TOKEN_DATABASE_URL=${DB_URL}\n`;

  test("its login reaches ONLY the refresh job, from its own file", async () => {
    const r = await run(REFRESH_JOB, { content: OWN });

    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.env).toContain(`SOCIAL_TOKEN_DATABASE_URL=${DB_URL}`);
    // the app container's shared login is still withheld (dedicated role)
    expect(r.env).not.toContain("DATABASE_URL=postgres://app:app");
    expectNoLeak(r);
  });

  test("the exchange job's file does not serve it, and the file must exist", async () => {
    const r = await run(REFRESH_JOB, null);

    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("social-publishing:token-refresh.env");
    expect(r.env).toBe("");
  });

  test("the Meta app secret is not its to read: a file carrying it refuses, value not printed", async () => {
    for (const name of [
      "SOCIAL_META_APP_SECRET",
      "SOCIAL_META_APP_SECRET_NEXT"
    ]) {
      const r = await run(REFRESH_JOB, {
        content: `${OWN}${name}=${META}\n`
      });

      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain(name);
      expect(r.env).toBe("");
      expectNoLeak(r);
    }
  });

  test("a loose mode and a missing login refuse like the exchange's", async () => {
    const loose = await run(REFRESH_JOB, { content: OWN, mode: 0o644 });
    const blank = await run(REFRESH_JOB, {
      content: "SOCIAL_TOKEN_DATABASE_URL=\n"
    });

    expect(loose.exitCode).not.toBe(0);
    expect(loose.env).toBe("");
    expect(blank.exitCode).not.toBe(0);
    expect(blank.env).toBe("");
  });
});

describe("generator", () => {
  test("only the declared jobs are listed and the names are never in the scoped file", () => {
    expect(JOB_SECRET_FILE.map((e) => e.target)).toEqual([
      JOB,
      REFRESH_JOB,
      REKEY_JOB
    ]);
    expect(jobSecretFileNames("logs:audit:purge")).toEqual([]);
    // The refresh job holds its login only: no provider client secret.
    expect(jobSecretFileNames(REFRESH_JOB)).toEqual([
      "SOCIAL_TOKEN_DATABASE_URL"
    ]);
    const granted = scopedPairs()
      .filter((p) => p.job === JOB)
      .map((p) => p.name);
    for (const name of jobSecretFileNames(JOB)) {
      expect(granted).not.toContain(name);
    }
    expect(readFileSync("ops/awcms-jobs.env-scoped", "utf8")).not.toContain(
      "SOCIAL_META_APP_SECRET"
    );
  });

  test("the runner block is the generator's rendering", () => {
    expect(readFileSync("ops/run-job.sh", "utf8")).toContain(
      renderRunnerSecretFile(JOB_SECRET_FILE)
    );
  });

  test("validation rejects a non-dedicated job, a shared login, and an optional-only entry", () => {
    expect(validateJobSecretFile([JOB, REFRESH_JOB, REKEY_JOB])).toEqual([]);
    expect(validateJobSecretFile(["other:job"]).join("\n")).toContain(
      "not a dedicated-role job"
    );
    const bad = [
      {
        target: JOB,
        required: [],
        optional: ["DATABASE_URL"],
        reason: "a long enough reason text"
      }
    ];
    const original = [...JOB_SECRET_FILE];
    (JOB_SECRET_FILE as unknown as unknown[]).splice(0, 1, ...bad);
    try {
      const problems = validateJobSecretFile([JOB, REFRESH_JOB]).join("\n");
      expect(problems).toContain("shared database login");
      expect(problems).toContain("at least one required variable");
    } finally {
      (JOB_SECRET_FILE as unknown as unknown[]).splice(0, 1, ...original);
    }
  });
});
