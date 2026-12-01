/**
 * The conservative backfill of `sql/466` (Issue #1485) against rows that
 * ALREADY EXIST when the migration runs, as a NON-superuser owner (the posture
 * FORCE ROW LEVEL SECURITY exists for).
 *
 * Why its own database: the shared harness migrates an empty database as a
 * superuser, which is exactly the setup in which a backfill that forgot FORCE
 * RLS (zero rows updated, or an unset-GUC abort) passes. Here the scratch
 * database is migrated up to `sql/465`, seeded with settled and open rows that
 * have no `terminal_at` (the column does not exist yet), the owner is demoted,
 * and `sql/466` is applied as that owner.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  copyFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { adminUrlForDatabase, integrationEnabled } from "./harness";

const REPO = new URL("../..", import.meta.url).pathname;
const SUFFIX = String(process.pid);
const DB = `awcms_bf466_${SUFFIX}`;
const OWNER = `awcms_bf466_owner_${SUFFIX}`;
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const TENANT = "b1485b00-0000-4000-8000-00000000000a";
const FILE_466 = "466_awcms_crm_follow_up_retention.sql";
const DAY = 24 * 60 * 60 * 1000;

function ownerUrl(): string {
  const url = new URL(adminUrlForDatabase(DB));

  url.username = OWNER;
  url.password = OWNER_PASSWORD;

  return url.toString();
}

async function runMigrator(dir: string): Promise<void> {
  const proc = Bun.spawn(["bun", path.join(REPO, "scripts/db-migrate.ts")], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: ownerUrl() }
  });
  const code = await proc.exited;

  if (code !== 0) {
    throw new Error(
      `db:migrate failed (${code}): ${await new Response(proc.stdout).text()} ${await new Response(proc.stderr).text()}`
    );
  }
}

/** A `sql/` directory of copies of every migration, `sql/466` optionally withheld. */
function migrationDir(include466: boolean): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bf466-"));

  mkdirSync(path.join(dir, "sql"));

  for (const name of readdirSync(path.join(REPO, "sql"))) {
    if (!name.endsWith(".sql")) continue;
    if (name === FILE_466 && !include466) continue;

    copyFileSync(path.join(REPO, "sql", name), path.join(dir, "sql", name));
  }

  return dir;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("sql/466 backfill of pre-existing rows, as a non-superuser owner", () => {
  let root: Bun.SQL;
  let scratch: Bun.SQL;
  const dirs: string[] = [];
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    root = new Bun.SQL(adminUrlForDatabase("postgres"), { max: 1 });
    await root.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await root.unsafe(`DROP ROLE IF EXISTS "${OWNER}"`);
    await root.unsafe(
      `CREATE ROLE "${OWNER}" LOGIN SUPERUSER PASSWORD '${OWNER_PASSWORD}'`
    );
    await root.unsafe(`CREATE DATABASE "${DB}" OWNER "${OWNER}"`);

    const before = migrationDir(false);

    dirs.push(before);
    await runMigrator(before);

    scratch = new Bun.SQL(adminUrlForDatabase(DB), { max: 2 });

    const stamp = new Date(Date.now() - 800 * DAY);

    await scratch`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'bf466', 'bf466')
    `;

    await scratch.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");

      const task = async (
        label: string,
        status: "open" | "completed"
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_crm_follow_up_tasks
            (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
             trigger_kind, title, status, assignee_mode, due_at, outcome,
             closed_at, created_at, updated_at)
          VALUES
            (${TENANT}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
             ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'lead_created',
             'Call back', ${status}, 'lead_owner', ${stamp},
             ${status === "completed" ? "reached" : null},
             ${status === "completed" ? stamp : null}, ${stamp}, ${stamp})
          RETURNING id
        `) as { id: string }[];

        ids[label] = rows[0]!.id;

        return rows[0]!.id;
      };

      const notification = async (
        label: string,
        taskId: string,
        status: "pending" | "enqueued"
      ): Promise<void> => {
        const rows = (await tx`
          INSERT INTO awcms_crm_follow_up_notifications
            (tenant_id, task_id, kind, recipient_tenant_user_id, scheduled_at,
             status, settled_at, created_at)
          VALUES
            (${TENANT}, ${taskId}, 'assigned', ${crypto.randomUUID()}, ${stamp},
             ${status}, ${status === "pending" ? null : stamp}, ${stamp})
          RETURNING id
        `) as { id: string }[];

        ids[label] = rows[0]!.id;
      };

      const closed = await task("closedTask", "completed");
      const open = await task("openTask", "open");

      await notification("settledNotice", closed, "enqueued");
      await notification("pendingNotice", open, "pending");
    });

    // The owner is now exactly a plain non-superuser role that owns every table.
    await root.unsafe(
      `ALTER ROLE "${OWNER}" NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`
    );

    const after = migrationDir(true);

    dirs.push(after);
    await runMigrator(after);
  });

  afterAll(async () => {
    await scratch?.close({ timeout: 1 });
    await root?.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await root?.unsafe(`DROP ROLE IF EXISTS "${OWNER}"`);
    await root?.close({ timeout: 1 });

    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  async function stampOf(table: string, id: string): Promise<Date | null> {
    const rows = (await scratch.unsafe(
      `SELECT terminal_at FROM ${table} WHERE id = $1`,
      [id]
    )) as { terminal_at: Date | null }[];

    return rows[0]!.terminal_at;
  }

  test("a pre-existing closed task and settled notification are stamped with the migration's instant; open and pending stay NULL", async () => {
    for (const [table, key] of [
      ["awcms_crm_follow_up_tasks", "closedTask"],
      ["awcms_crm_follow_up_notifications", "settledNotice"]
    ] as const) {
      const at = await stampOf(table, ids[key]!);

      expect(
        at,
        `${key} must be stamped (FORCE RLS must not hide it)`
      ).not.toBeNull();
      expect(Date.now() - new Date(at!).getTime()).toBeLessThan(10 * 60_000);
    }

    expect(
      await stampOf("awcms_crm_follow_up_tasks", ids.openTask!)
    ).toBeNull();
    expect(
      await stampOf("awcms_crm_follow_up_notifications", ids.pendingNotice!)
    ).toBeNull();
  });

  test("the guards and FORCE RLS are back on after the migration", async () => {
    const rows = (await scratch`
      SELECT c.relname, c.relforcerowsecurity AS forced,
             (SELECT bool_and(t.tgenabled <> 'D') FROM pg_trigger t
               WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers_on
      FROM pg_class c
      WHERE c.relname IN ('awcms_crm_follow_up_tasks',
                          'awcms_crm_follow_up_notifications')
    `) as { relname: string; forced: boolean; triggers_on: boolean }[];

    expect(rows).toHaveLength(2);

    for (const row of rows) {
      expect(row.forced, row.relname).toBe(true);
      expect(row.triggers_on, row.relname).toBe(true);
    }
  });

  test("the stamped rows are NOT deletable before a full window has passed, even by the worker", async () => {
    const deleted = await scratch.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE "awcms_worker"');
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;

      const notices = (await tx`
        DELETE FROM awcms_crm_follow_up_notifications
        WHERE id = ${ids.settledNotice!} RETURNING id
      `) as unknown[];
      const tasks = (await tx`
        DELETE FROM awcms_crm_follow_up_tasks
        WHERE id = ${ids.closedTask!} RETURNING id
      `) as unknown[];

      return [notices.length, tasks.length];
    });

    expect(deleted).toEqual([0, 0]);
  });
});
