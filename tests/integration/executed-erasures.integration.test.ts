/**
 * Issue #2404: the ledger of executed erasures (`sql/1180`) and the list
 * exported from it (`deploy/backup/export-erasures.sh`), against a real
 * PostgreSQL. The telegram, form and WhatsApp paths are asserted in their own
 * suites.
 *
 * Gated on `DATABASE_URL`; the export cases also need `psql`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ensureHandlerDatabaseReady,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";

const ROOT = path.join(import.meta.dir, "..", "..");
const fx = createCrmFixture("ledger-2404");
const { call, admin } = fx;

let world: Awaited<ReturnType<typeof fx.buildBase>>;

const newLead = async (name: string) =>
  (await fx.lead(world.owner.token, world.pipe.a, name, null)).id as string;

const anonymize = (id: string) =>
  call(anonymizeLead, {
    method: "POST",
    path: `${BASE}/leads/${id}/anonymize`,
    params: { id },
    token: world.wide.token
  });

const entries = async (targetId: string) => [
  ...((await admin()`
    SELECT tenant_id, kind, scope FROM awcms_executed_erasures
    WHERE target_id = ${targetId}
  `) as { tenant_id: string; kind: string; scope: string | null }[])
];

function exportList(env: Record<string, string> = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "erasures-"));
  const result = Bun.spawnSync(
    ["bash", path.join(ROOT, "deploy", "backup", "export-erasures.sh")],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        DATABASE_URL: process.env.DATABASE_URL!,
        BACKUP_DIR: directory,
        ...env
      }
    }
  );
  const files = readdirSync(directory).sort();
  const list = files.find((name) => name.endsWith(".erasures.jsonl"));
  const lines = list
    ? readFileSync(path.join(directory, list), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

  rmSync(directory, { recursive: true, force: true });

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
    files,
    lines
  };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the ledger of executed erasures (Issue #2404)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("ledger-2404");
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("an anonymized lead is listed once, by id", async () => {
    if (!world) return;
    const id = await newLead("Listed");

    expect((await anonymize(id)).status).toBe(200);
    expect(await entries(id)).toEqual([
      { tenant_id: world.tenantId, kind: "crm_lead", scope: null }
    ]);
  });

  test("an erasure fails when its entry cannot be written", async () => {
    if (!world) return;
    const id = await newLead("No entry");

    await admin()`REVOKE INSERT ON awcms_executed_erasures FROM awcms_erasure_recorder`;

    try {
      const answer = await anonymize(id).catch(() => null);

      expect(answer?.status ?? 500).toBe(500);
    } finally {
      await admin()`GRANT INSERT ON awcms_executed_erasures TO awcms_erasure_recorder`;
    }

    const [lead] = (await admin()`
      SELECT status, display_name FROM awcms_crm_leads WHERE id = ${id}
    `) as { status: string; display_name: string }[];

    expect(lead).toEqual({ status: "open", display_name: "No entry" });
  });

  test("the runtime role cannot write, change or remove an entry", async () => {
    if (!world) return;

    for (const statement of [
      `INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id)
       VALUES ('${world.tenantId}', 'crm_lead', gen_random_uuid())`,
      "UPDATE awcms_executed_erasures SET executed_at = now()",
      "DELETE FROM awcms_executed_erasures"
    ]) {
      const refused = await admin()
        .begin(async (tx) => {
          await tx`SET LOCAL ROLE awcms_app`;
          await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
          await tx.unsafe(statement);
        })
        .then(
          () => false,
          (error: unknown) => String(error).includes("permission denied")
        );

      expect(refused).toBe(true);
    }
  });

  test("the backfill lists what the database still knows, and only once", async () => {
    if (!world) return;
    const id = await newLead("Before the ledger");

    expect((await anonymize(id)).status).toBe(200);
    await admin()`DELETE FROM awcms_executed_erasures`;

    const migration = readFileSync(
      path.join(ROOT, "sql", "1180_awcms_executed_erasures.sql"),
      "utf8"
    );
    const backfill = migration.slice(migration.lastIndexOf("DO $$"));

    await admin().unsafe(backfill);
    await admin().unsafe(backfill);

    expect(await entries(id)).toHaveLength(1);
  });

  const exportTest = Bun.which("psql") ? test : test.skip;

  exportTest("the export writes a whole list and prints no id", async () => {
    if (!world) return;
    const id = await newLead("Exported");

    expect((await anonymize(id)).status).toBe(200);

    const run = exportList();

    expect(run.exitCode).toBe(0);
    expect(run.lines[0]).toMatchObject({ format: "awcms-erasures/1" });
    expect(run.lines).toContainEqual(
      expect.objectContaining({ kind: "crm_lead", id })
    );
    expect(run.lines.at(-1)).toEqual({
      count: run.lines.length - 2,
      manual_repeat: 0
    });
    expect(run.output).not.toContain(id);
    expect(run.output).not.toContain(world.tenantId);
  });

  exportTest(
    "a role that row-level security would filter writes no list",
    () => {
      if (!world) return;
      const run = exportList({ PGOPTIONS: "-c role=awcms_app" });

      expect(run.exitCode).not.toBe(0);
      expect(run.files).toEqual([]);
    }
  );
});
