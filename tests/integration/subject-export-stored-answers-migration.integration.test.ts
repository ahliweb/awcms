/**
 * `sql/1170` (Issue #2417) against stored answers that ALREADY EXIST in two
 * tenants, run by the repository's own migrator as a NON-superuser owner.
 *
 * Why its own database: the shared harness migrates an empty database as a
 * superuser, which is exactly the setup in which a delete that forgot FORCE RLS
 * passes. Here the scratch database is migrated up to the file before, seeded,
 * the owner is demoted, and `sql/1170` is applied as that owner.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  adminUrlForDatabase,
  assertRejected,
  integrationEnabled
} from "./harness";

const REPO = new URL("../..", import.meta.url).pathname;
const SUFFIX = String(process.pid);
const DB = `awcms_m1170_${SUFFIX}`;
const OWNER = `awcms_m1170_owner_${SUFFIX}`;
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const FILE = "1170_awcms_subject_export_stored_answers_removed.sql";
const SCOPE = "data_lifecycle_subject_export";
const TENANTS = [
  "b2417000-0000-4000-8000-00000000000a",
  "b2417000-0000-4000-8000-00000000000b"
];

async function runMigrator(
  dir: string
): Promise<{ code: number; output: string }> {
  const url = new URL(adminUrlForDatabase(DB));

  url.username = OWNER;
  url.password = OWNER_PASSWORD;

  const proc = Bun.spawn(["bun", path.join(REPO, "scripts/db-migrate.ts")], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: url.toString() }
  });
  const code = await proc.exited;
  const output =
    (await new Response(proc.stdout).text()) +
    (await new Response(proc.stderr).text());

  return { code, output };
}

/** A `sql/` directory with copies of the migrations up to, or through, the file. */
function migrationDir(includeFile: boolean): string {
  const dir = mkdtempSync(path.join(tmpdir(), "m1170-"));

  mkdirSync(path.join(dir, "sql"));

  for (const name of readdirSync(path.join(REPO, "sql"))) {
    if (!name.endsWith(".sql")) continue;
    const number = Number(name.split("_")[0]);
    if (number > 1170 || (name === FILE && !includeFile)) continue;

    copyFileSync(path.join(REPO, "sql", name), path.join(dir, "sql", name));
  }

  return dir;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("sql/1170 as a non-superuser owner", () => {
  let root: Bun.SQL;
  let scratch: Bun.SQL;
  const dirs: string[] = [];

  const scopes = async (): Promise<string[]> =>
    (
      (await scratch`
        SELECT tenant_id::text || ' ' || request_scope AS row
        FROM awcms_idempotency_keys ORDER BY 1
      `) as { row: string }[]
    ).map((entry) => entry.row);

  const insert = (tenantId: string, scope: string, key: string, body: object) =>
    scratch`
      INSERT INTO awcms_idempotency_keys
        (tenant_id, request_scope, actor_key, idempotency_key, request_hash,
         response_status, response_body)
      VALUES (${tenantId}, ${scope}, 'anonymous', ${key}, 'h', 200, ${body})
    `;

  const withRows = { data: { tables: [{ rows: [{ display_name: "x" }] }] } };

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
    const first = await runMigrator(before);
    if (first.code !== 0) throw new Error(first.output);

    scratch = new Bun.SQL(adminUrlForDatabase(DB), { max: 2 });

    for (const [index, tenantId] of TENANTS.entries()) {
      await scratch`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenantId}, ${`m1170-${index}`}, 'm1170')
      `;
      await insert(tenantId, SCOPE, "export", withRows);
      await insert(tenantId, "another_scope", "other", withRows);
    }

    await root.unsafe(`ALTER ROLE "${OWNER}" NOSUPERUSER NOBYPASSRLS`);
  }, 300_000);

  afterAll(async () => {
    await scratch?.close();
    await root?.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await root?.unsafe(`DROP ROLE IF EXISTS "${OWNER}"`);
    await root?.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test("fails and changes nothing when a stored answer survives the delete", async () => {
    await scratch.unsafe(`
      CREATE FUNCTION m1170_keep() RETURNS trigger LANGUAGE plpgsql
        AS 'BEGIN RETURN NULL; END';
      CREATE TRIGGER m1170_keep BEFORE DELETE ON awcms_idempotency_keys
        FOR EACH ROW EXECUTE FUNCTION m1170_keep();
    `);
    const through = migrationDir(true);
    dirs.push(through);

    const result = await runMigrator(through);

    expect(result.code).not.toBe(0);
    expect(result.output).toContain("stored subject export answers remain");
    expect(await scopes()).toHaveLength(4);
    // The failed run rolled FORCE back with everything else.
    const rls = (await scratch`
      SELECT relforcerowsecurity FROM pg_class
      WHERE relname = 'awcms_idempotency_keys'
    `) as { relforcerowsecurity: boolean }[];
    expect(rls[0]!.relforcerowsecurity).toBe(true);
    await scratch.unsafe("DROP TRIGGER m1170_keep ON awcms_idempotency_keys");
  }, 300_000);

  test("removes the export answers of both tenants, keeps other scopes and FORCE", async () => {
    const through = migrationDir(true);
    dirs.push(through);

    const result = await runMigrator(through);

    expect(result.output).toContain(`apply ${FILE}`);
    expect(await scopes()).toEqual(
      TENANTS.map((tenantId) => `${tenantId} another_scope`)
    );
    const rls = (await scratch`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname = 'awcms_idempotency_keys'
    `) as { relrowsecurity: boolean; relforcerowsecurity: boolean }[];
    expect(rls[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true
    });
  }, 300_000);

  test("afterwards the export scope refuses rows and a free-text reason", async () => {
    const [tenantId] = TENANTS as [string, string];

    for (const body of [
      withRows,
      { data: { tables: [{ actorStampedRows: [{ id: "x" }] }] } },
      { data: { request: { id: "x", reason: "why" }, tables: [] } }
    ]) {
      const error = await assertRejected(
        Promise.resolve(insert(tenantId, SCOPE, "refused", body)),
        "rows in a stored export answer"
      );
      expect(error.message).toContain(
        "awcms_idempotency_keys_export_receipt_only"
      );
    }

    for (const literal of [`'"text"'`, `'[]'`, "'1'", "'null'"]) {
      const error = await assertRejected(
        Promise.resolve(
          scratch.unsafe(`
            INSERT INTO awcms_idempotency_keys
              (tenant_id, request_scope, actor_key, idempotency_key,
               request_hash, response_status, response_body)
            VALUES ('${tenantId}', '${SCOPE}', 'anonymous', 'no-object', 'h',
                    200, ${literal}::jsonb)
          `)
        ),
        `a stored export answer that is ${literal}`
      );
      expect(error.message).toContain(
        "awcms_idempotency_keys_export_receipt_only"
      );
    }

    await insert(tenantId, SCOPE, "receipt", {
      data: {
        request: { id: "x" },
        tables: [{ rows: [], actorStampedRows: [], rowIds: ["x"] }]
      }
    });
  });
});
