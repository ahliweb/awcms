/**
 * Issue #2437 (ADR-0207): what a restore brings back that lets somebody in is
 * ended again. `deploy/backup/end-restored-access.sql` through
 * `restore-postgres.sh`, and on its own as a role bound by row-level security,
 * against a real PostgreSQL.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ensureHandlerDatabaseReady,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";

const ROOT = path.join(import.meta.dir, "..", "..");
const BACKUP_SCRIPTS = path.join(ROOT, "deploy", "backup");
const fx = createCrmFixture("restore-2437");
const { admin } = fx;

const LIVE = "restored_access_2437";
const BOUND_ROLE = "awcms_it_access_2437";
// The login of a role that exists only during this suite.
const BOUND_LOGIN = ["restored", "access", "2437"].join("-");

let world: Awaited<ReturnType<typeof fx.buildBase>>;
let directory: string;
let dump: string;

const urlFor = (database: string, user?: string) =>
  Object.assign(new URL(process.env.DATABASE_URL!), {
    pathname: `/${database}`,
    ...(user ? { username: user, password: BOUND_LOGIN } : {})
  }).toString();

const run = (command: string[]) =>
  Bun.spawnSync(command, {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: process.env.DATABASE_URL!,
      BACKUP_DIR: directory
    }
  });

/** What can still be used to get in, and the audit entries of ending it. */
async function usable() {
  const sql = new Bun.SQL(urlFor(LIVE), { max: 1 });

  try {
    const [row] = (await sql`
      SELECT
        (SELECT count(*) FROM awcms_sessions
          WHERE revoked_at IS NULL AND expires_at > now())::int AS sessions,
        (SELECT count(*) FROM awcms_password_reset_tokens
          WHERE used_at IS NULL AND expires_at > now())::int AS resets,
        (SELECT count(*) FROM awcms_invitations
          WHERE status = 'pending' AND expires_at > now())::int AS invitations,
        (SELECT count(*) FROM awcms_mfa_challenges
          WHERE consumed_at IS NULL AND expires_at > now())::int AS challenges,
        (SELECT count(*) FROM awcms_telegram_link_codes
          WHERE consumed_at IS NULL AND invalidated_at IS NULL
            AND expires_at > now())::int AS codes,
        (SELECT count(*) FROM awcms_audit_events
          WHERE action = 'restore.access_ended')::int AS audits
    `) as Record<string, number>[];

    return { ...row! };
  } finally {
    await sql.close();
  }
}

const ENDED = {
  sessions: 0,
  resets: 0,
  invitations: 0,
  challenges: 0,
  codes: 0,
  audits: 1
};

const toolsPresent =
  Bun.which("psql") && Bun.which("pg_dump") && Bun.which("pg_restore");
const suite = integrationEnabled && toolsPresent ? describe : describe.skip;

suite("access a restore brings back is ended (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("restore-2437");

    // One of each, still usable when the backup is made. The owner's sessions
    // come from the login of the fixture.
    const [owner] = (await admin()`
      SELECT id, identity_id FROM awcms_tenant_users
      WHERE id = ${world.owner.tenantUserId}
    `) as { id: string; identity_id: string }[];
    const digest = "a".repeat(64);

    await admin()`
      INSERT INTO awcms_password_reset_tokens
        (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${world.tenantId}, ${owner!.identity_id}, ${digest},
              now() + interval '1 hour')
    `;
    await admin()`
      INSERT INTO awcms_invitations
        (tenant_id, login_identifier, display_name, token_hash,
         invited_by_tenant_user_id, expires_at)
      VALUES (${world.tenantId}, 'invited@example.com', 'Invited', ${digest},
              ${owner!.id}, now() + interval '1 day')
    `;
    await admin()`
      INSERT INTO awcms_mfa_challenges
        (tenant_id, identity_id, challenge_token_hash, expires_at)
      VALUES (${world.tenantId}, ${owner!.identity_id}, ${digest},
              now() + interval '10 minutes')
    `;
    await admin()`
      INSERT INTO awcms_telegram_link_codes
        (tenant_id, principal_id, code_hash, expires_at)
      VALUES (${world.tenantId}, ${owner!.id}, ${digest},
              now() + interval '10 minutes')
    `;

    directory = mkdtempSync(path.join(tmpdir(), "restored-access-"));
    dump = path.join(directory, "before.dump");
    expect(
      run([
        "pg_dump",
        "--format=custom",
        `--file=${dump}`,
        `--dbname=${process.env.DATABASE_URL!}`
      ]).exitCode
    ).toBe(0);
  }, 120_000);

  afterAll(async () => {
    if (world) {
      await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
      await admin().unsafe(`DROP ROLE IF EXISTS ${BOUND_ROLE}`);
      rmSync(directory, { recursive: true, force: true });
    }
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  /** A live database that holds what the backup holds. */
  async function freshCopy() {
    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    await admin().unsafe(`CREATE DATABASE ${LIVE}`);
    expect(run(["pg_restore", `--dbname=${urlFor(LIVE)}`, dump]).exitCode).toBe(
      0
    );
  }

  test("access taken away after the backup stays taken away", async () => {
    if (!world) return;
    await freshCopy();
    const live = new Bun.SQL(urlFor(LIVE), { max: 1 });

    try {
      // Signed out after the backup was made.
      await live`UPDATE awcms_sessions SET revoked_at = now()`;
    } finally {
      await live.close();
    }

    const restored = run([
      "bash",
      path.join(BACKUP_SCRIPTS, "restore-postgres.sh"),
      dump,
      `--target=${LIVE}`,
      "--yes"
    ]);

    expect(restored.stderr.toString()).not.toContain("restore-postgres: ");
    expect(restored.exitCode).toBe(0);
    expect(restored.stdout.toString()).toContain(
      "ended the sessions, links and codes"
    );
    expect(await usable()).toEqual(ENDED);
  }, 120_000);

  test("it works under row-level security, and twice gives the same", async () => {
    if (!world) return;
    await freshCopy();
    expect((await usable()).sessions).toBeGreaterThan(0);

    await admin().unsafe(`DROP ROLE IF EXISTS ${BOUND_ROLE}`);
    await admin().unsafe(
      `CREATE ROLE ${BOUND_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${BOUND_LOGIN}'`
    );
    const live = new Bun.SQL(urlFor(LIVE), { max: 1 });

    try {
      await live.unsafe(
        `GRANT SELECT ON awcms_tenants TO ${BOUND_ROLE};
         GRANT SELECT, UPDATE ON awcms_sessions, awcms_password_reset_tokens,
           awcms_invitations, awcms_session_handoff_codes,
           awcms_mfa_challenges, awcms_telegram_link_codes TO ${BOUND_ROLE};
         GRANT INSERT ON awcms_audit_events TO ${BOUND_ROLE};`
      );
    } finally {
      await live.close();
    }

    const end = () =>
      run([
        "psql",
        `--dbname=${urlFor(LIVE, BOUND_ROLE)}`,
        "--no-psqlrc",
        "--quiet",
        "--tuples-only",
        "--no-align",
        "--set=ON_ERROR_STOP=1",
        `--file=${path.join(BACKUP_SCRIPTS, "end-restored-access.sql")}`
      ]);
    const counts = (result: ReturnType<typeof end>) =>
      JSON.parse(result.stdout.toString().trim()) as Record<string, number>;

    const first = end();

    expect(first.stderr.toString()).toBe("");
    expect(first.exitCode).toBe(0);
    expect(counts(first).sessions).toBeGreaterThan(0);
    expect(counts(first)).toMatchObject({
      passwordResetLinks: 1,
      invitations: 1,
      mfaChallenges: 1,
      telegramLinkCodes: 1
    });
    expect(await usable()).toEqual(ENDED);

    const second = end();

    expect(second.exitCode).toBe(0);
    expect(Object.values(counts(second))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await usable()).toEqual(ENDED);

    // Its grants are in the copy, so the copy goes before the role can.
    await admin().unsafe(`DROP DATABASE ${LIVE} WITH (FORCE)`);
  }, 120_000);
});
