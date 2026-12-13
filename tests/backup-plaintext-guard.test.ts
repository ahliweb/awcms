/**
 * Issue #1999 — production, and any host configured to copy a backup away,
 * must not write or ship an unencrypted dump by accident.
 *
 * Both scripts are executed for real, not mocked. Every case stops INSIDE the
 * guard or immediately after it: the environment handed to each run carries no
 * `DATABASE_URL` and no `OFFSITE_SSH_TARGET` unless the case is about one, so
 * a run that passes the guard dies on the next missing prerequisite instead of
 * touching a database or a network. That is also what makes the positive cases
 * meaningful — "the guard let this through" is proven by the error that comes
 * AFTER it, whatever `pg_dump`/`rsync` the machine happens to have.
 *
 * Verified first, before the guard existed: with `APP_ENV=production` and
 * neither key variable set, `backup-postgres.sh` ran straight past the paired
 * check into `pg_dump`, and `offsite-copy.sh` would rsync a `.dump` off the
 * host with no complaint. Neither script read `APP_ENV` at all.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const BACKUP_SCRIPT = path.join(
  import.meta.dir,
  "..",
  "deploy",
  "backup",
  "backup-postgres.sh"
);
const OFFSITE_SCRIPT = path.join(
  import.meta.dir,
  "..",
  "deploy",
  "backup",
  "offsite-copy.sh"
);

/** The refusal each script prints; asserted by text, so a reworded guard that
 *  stops refusing cannot pass by accident. */
const BACKUP_REFUSAL = "refusing to write an unencrypted backup";
const OFFSITE_REFUSAL = "refusing to copy unencrypted dump(s) off this host";

type Run = { exitCode: number | null; stdout: string; stderr: string };

/**
 * A deliberately bare environment: PATH and HOME only, plus what the case sets.
 * Inheriting the developer's own environment would hand the script a real
 * `DATABASE_URL`.
 */
function run(
  script: string,
  env: Record<string, string>,
  args: string[] = []
): Run {
  const result = Bun.spawnSync(["bash", script, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      ...env
    },
    stdout: "pipe",
    stderr: "pipe"
  });

  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8")
  };
}

describe("backup-postgres.sh refuses an unencrypted dump where it would escape", () => {
  function withKeys(dir: string): Record<string, string> {
    const recipients = path.join(dir, "age-recipients.txt");
    const hmac = path.join(dir, "hmac.key");

    // Shape only: nothing here decrypts or signs anything. The guard checks
    // that both are configured and present, which is all these prove.
    writeFileSync(recipients, "age1exampleexampleexampleexample\n");
    writeFileSync(hmac, "not-a-real-key\n");

    return {
      BACKUP_AGE_RECIPIENTS_FILE: recipients,
      BACKUP_HMAC_KEY_FILE: hmac
    };
  }

  test("APP_ENV=production with neither key variable is refused", () => {
    const result = run(BACKUP_SCRIPT, { APP_ENV: "production" });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(BACKUP_REFUSAL);
    expect(result.stderr).toContain("APP_ENV=production");
  });

  test("a host configured to copy backups away is refused even outside production", () => {
    const result = run(BACKUP_SCRIPT, {
      OFFSITE_SSH_TARGET: "backup@second-host:/var/backups/awcms"
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(BACKUP_REFUSAL);
    expect(result.stderr).toContain("OFFSITE_SSH_TARGET");
  });

  test("the offline/LAN profile is unchanged: no production, no off-site, no refusal", () => {
    const result = run(BACKUP_SCRIPT, {});

    expect(result.stderr).not.toContain(BACKUP_REFUSAL);
  });

  test("production with both key variables set passes the guard", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "awcms-backup-guard-"));

    try {
      const result = run(BACKUP_SCRIPT, {
        APP_ENV: "production",
        ...withKeys(dir)
      });

      expect(result.stderr).not.toContain(BACKUP_REFUSAL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BACKUP_ALLOW_PLAINTEXT=1 accepts it and says so out loud", () => {
    const result = run(BACKUP_SCRIPT, {
      APP_ENV: "production",
      BACKUP_ALLOW_PLAINTEXT: "1"
    });

    expect(result.stderr).not.toContain(BACKUP_REFUSAL);
    expect(result.stdout).toContain("WARNING: writing an UNENCRYPTED dump");
  });

  for (const value of ["true", "yes", "0", "", " 1"])
    test(`BACKUP_ALLOW_PLAINTEXT=${JSON.stringify(value)} is not a yes`, () => {
      const result = run(BACKUP_SCRIPT, {
        APP_ENV: "production",
        BACKUP_ALLOW_PLAINTEXT: value
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(BACKUP_REFUSAL);
    });

  test("APP_ENV=staging is not production", () => {
    const result = run(BACKUP_SCRIPT, { APP_ENV: "staging" });

    expect(result.stderr).not.toContain(BACKUP_REFUSAL);
  });
});

describe("offsite-copy.sh refuses to carry a plaintext dump off the host", () => {
  const TARGET = {
    OFFSITE_SSH_TARGET: "backup@second-host:/var/backups/awcms"
  };

  test("a .dump argument is refused, and it is refused by name before any transfer", () => {
    const result = run(OFFSITE_SCRIPT, TARGET, [
      "/var/backups/awcms/awcms_db_20261213_000000Z.dump"
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(OFFSITE_REFUSAL);
    expect(result.stderr).toContain("awcms_db_20261213_000000Z.dump");
    // Not "not a file": the refusal happens before the per-file loop, so a
    // path that does not exist yet is still refused for the right reason.
    expect(result.stdout).not.toContain("copying");
  });

  test("one plaintext dump among encrypted artifacts refuses the whole invocation", () => {
    const result = run(OFFSITE_SCRIPT, TARGET, [
      "/var/backups/awcms/a.dump.age",
      "/var/backups/awcms/a.dump.age.sha256",
      "/var/backups/awcms/a.dump",
      "/var/backups/awcms/a.dump.age.manifest.json"
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(OFFSITE_REFUSAL);
    expect(result.stderr).toContain("a.dump");
  });

  test("the encrypted artifact and its sidecars are not refused", () => {
    const result = run(OFFSITE_SCRIPT, TARGET, [
      "/var/backups/awcms/a.dump.age",
      "/var/backups/awcms/a.dump.age.sha256",
      "/var/backups/awcms/a.dump.age.manifest.json",
      "/var/backups/awcms/a.dump.age.manifest.json.hmac"
    ]);

    expect(result.stderr).not.toContain(OFFSITE_REFUSAL);
  });

  test("BACKUP_ALLOW_PLAINTEXT=1 accepts it and says so out loud", () => {
    const result = run(
      OFFSITE_SCRIPT,
      { ...TARGET, BACKUP_ALLOW_PLAINTEXT: "1" },
      ["/var/backups/awcms/a.dump"]
    );

    expect(result.stderr).not.toContain(OFFSITE_REFUSAL);
    expect(result.stdout).toContain("WARNING: copying UNENCRYPTED dump(s)");
  });

  test("--help still works and copies nothing", () => {
    const result = run(OFFSITE_SCRIPT, TARGET, ["--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("BACKUP_ALLOW_PLAINTEXT=1");
  });
});
