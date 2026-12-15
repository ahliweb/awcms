/**
 * Retention of expired export runs and their artifact files (Issue #1969,
 * finding B-PERF-04) against a real PostgreSQL and a real temp directory:
 *
 *   - a run is deleted, file first, once `expires_at` is more than one day past;
 *   - a failed run (NULL `expires_at`) and a run that has not expired are never
 *     touched;
 *   - a run whose file cannot be removed keeps its row;
 *   - the runtime role (`awcms_app`) cannot move `expires_at` backward or clear
 *     it (`sql/192`), while forward moves and other columns still pass.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the purge and the `sql/191` floor both compare with the
 * database's `now()`. Boundaries are probed an hour either side of the window.
 *
 * The scheduled path is run AS `awcms_worker` (a real login, not `SET ROLE`),
 * because the point of `sql/191` is what that role cannot do: its DELETE is
 * bounded per row by a RESTRICTIVE policy, so even an unconditional
 * `DELETE FROM ...` removes only rows past the window.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { createLegalHold } from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  previewExpiredExportRuns,
  purgeExpiredExportRuns
} from "../../src/modules/reporting/application/export-retention-purge";
import { ExportArtifactPathError } from "../../src/modules/reporting/infrastructure/local-export-adapter";
import { REPORTING_EXPORT_RUNS_LIFECYCLE_KEY } from "../../src/modules/reporting/module";
import {
  REPORTING_EXPORT_RETENTION_FLOOR_POLICIES,
  REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction
} from "../../scripts/security-readiness";
import { runExportsPurge } from "../../scripts/reporting-exports-purge";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";

const TENANT_A = "a1969a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1969a00-0000-4000-8000-00000000000b";
/** Not `active`: the job must reach them all. */
const TENANT_SUSPENDED = "a1969a00-0000-4000-8000-00000000000c";
const ACTOR = "a1969a00-0000-4000-8000-0000000000cc";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;

let root = "";

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1969', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1969', 'Tenant B', 'active'),
      (${TENANT_SUSPENDED}, 'tenant-s-1969', 'Tenant S', 'suspended')
    ON CONFLICT (id) DO NOTHING
  `;
}

type SeedRun = {
  tenantId?: string;
  /** Hours since `expires_at`; negative = still in the future; `null` = NULL (a failed run). */
  expiredHoursAgo: number | null;
  status?: "completed" | "failed";
  /** Write the artifact file too. Default true for a completed run. */
  withFile?: boolean;
};

/** Seeded by the superuser: it bypasses RLS, so the row lands where it is told. */
async function seedRun(
  input: SeedRun
): Promise<{ id: string; path: string | null }> {
  const tenantId = input.tenantId ?? TENANT_A;
  const status = input.status ?? "completed";
  let path: string | null = null;

  if (status === "completed") {
    const dir = join(root, tenantId, "reporting", "access_audit_summary");

    mkdirSync(dir, { recursive: true });
    path = join(dir, `${crypto.randomUUID()}.csv`);
    if (input.withFile ?? true) writeFileSync(path, "metricKey,label,value\n");
  }

  const rows = (await getAdminSql()`
    INSERT INTO awcms_reporting_export_runs
      (tenant_id, projection_key, format, status, storage_path, expires_at)
    VALUES
      (${tenantId}, 'reporting.access_audit_summary', 'csv', ${status}, ${path},
       CASE WHEN ${input.expiredHoursAgo}::int IS NULL THEN NULL
            ELSE now() - make_interval(hours => ${input.expiredHoursAgo}::int) END)
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, path };
}

async function runIds(tenantId = TENANT_A): Promise<Set<string>> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_reporting_export_runs WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

async function holdOn(
  tenantId: string,
  descriptorKey: string | null
): Promise<void> {
  await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    createLegalHold(tx, tenantId, ACTOR, {
      descriptorKey,
      scopeDescription: "Preserve data for an ongoing legal matter.",
      reason: "Litigation hold opened 2026-12 - do not purge.",
      authorityReference: "Court order 2026-12-CV-001",
      endsAt: null
    })
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("reporting export retention (integration, Issue #1969)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    root = mkdtempSync(join(tmpdir(), "awcms-export-retention-"));
  });
  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await seedTenants();
  });

  const asWorker = (): Bun.SQL => getWorkerRoleSql();

  /** The scheduled path needs the real worker login; skip, loudly, where the cluster has none. */
  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      if (!workerRoleActivated) {
        console.warn(`SKIPPED (awcms_worker is not activated): ${name}`);

        return;
      }

      await body();
    });
  }

  describe("what is due", () => {
    workerTest(
      "boundary: expired a day minus an hour is kept, a day plus an hour is deleted with its file",
      async () => {
        const live = await seedRun({ expiredHoursAgo: -days(3) });
        const justExpired = await seedRun({ expiredHoursAgo: 1 });
        const insideGrace = await seedRun({ expiredHoursAgo: days(1) - 1 });
        const due = await seedRun({ expiredHoursAgo: days(1) + 1 });
        const old = await seedRun({ expiredHoursAgo: days(60) });

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          noHold,
          {
            rootPath: root
          }
        );

        expect(result).toEqual({
          purgedRows: 2,
          artifactsRemoved: 2,
          artifactFailures: 0,
          skippedForLegalHold: false
        });
        expect(await runIds()).toEqual(
          new Set([live.id, justExpired.id, insideGrace.id])
        );
        expect(existsSync(due.path!)).toBe(false);
        expect(existsSync(old.path!)).toBe(false);
        for (const kept of [live, justExpired, insideGrace]) {
          expect(existsSync(kept.path!)).toBe(true);
        }
      }
    );

    workerTest(
      "a failed run (NULL expires_at) is never deleted, at any age",
      async () => {
        const failed = await seedRun({
          expiredHoursAgo: null,
          status: "failed"
        });

        await getAdminSql()`
          UPDATE awcms_reporting_export_runs
          SET created_at = now() - interval '3000 days' WHERE id = ${failed.id}
        `;

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          noHold,
          {
            rootPath: root
          }
        );

        expect(result.purgedRows).toBe(0);
        expect(await runIds()).toEqual(new Set([failed.id]));
      }
    );

    workerTest(
      "a file that is already gone does not keep its row (the retry after a crash)",
      async () => {
        const crashed = await seedRun({
          expiredHoursAgo: days(5),
          withFile: false
        });

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          noHold,
          {
            rootPath: root
          }
        );

        expect(result.purgedRows).toBe(1);
        expect(result.artifactsRemoved).toBe(0);
        expect((await runIds()).has(crashed.id)).toBe(false);
      }
    );

    workerTest(
      "is bounded per batch and finishes over several passes",
      async () => {
        for (let i = 0; i < 5; i += 1)
          await seedRun({ expiredHoursAgo: days(5) });

        const pass = () =>
          purgeExpiredExportRuns(asWorker(), TENANT_A, noHold, {
            rootPath: root,
            batchLimit: 2
          });

        expect((await pass()).purgedRows).toBe(2);
        expect((await runIds()).size).toBe(3);
        expect([
          (await pass()).purgedRows,
          (await pass()).purgedRows,
          (await pass()).purgedRows
        ]).toEqual([2, 1, 0]);
      }
    );

    workerTest(
      "writes one audit event with counts only, never a path",
      async () => {
        await seedRun({ expiredHoursAgo: days(5) });
        await purgeExpiredExportRuns(asWorker(), TENANT_A, noHold, {
          rootPath: root,
          correlationId: "corr-1969"
        });

        const events = (await getAdminSql()`
          SELECT resource_type, attributes::text AS attributes
          FROM awcms_audit_events
          WHERE tenant_id = ${TENANT_A} AND module_key = 'reporting'
            AND action = 'purge'
        `) as { resource_type: string; attributes: string }[];

        expect(events).toHaveLength(1);
        expect(events[0]!.resource_type).toBe("export_run");
        expect(events[0]!.attributes).toContain('"purgedRows": 1');
        expect(events[0]!.attributes).not.toContain(root);
      }
    );

    workerTest(
      "the dry run counts the same rows and changes nothing",
      async () => {
        const due = await seedRun({ expiredHoursAgo: days(5) });
        await seedRun({ expiredHoursAgo: -days(1) });

        expect(
          await previewExpiredExportRuns(asWorker(), TENANT_A, noHold)
        ).toEqual({ dueRows: 1, skippedForLegalHold: false });
        expect((await runIds()).size).toBe(2);
        expect(existsSync(due.path!)).toBe(true);
      }
    );
  });

  describe("a file that cannot be removed keeps its row", () => {
    workerTest(
      "a stored path outside <root>/<tenantId>/ is refused, the file is untouched and the row stays",
      async () => {
        const outsideDir = mkdtempSync(join(tmpdir(), "awcms-outside-"));
        const outside = join(outsideDir, "precious.txt");

        writeFileSync(outside, "not an export");

        const stray = await seedRun({ expiredHoursAgo: days(5) });

        await getAdminSql()`
          UPDATE awcms_reporting_export_runs SET storage_path = ${outside}
          WHERE id = ${stray.id}
        `;

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          noHold,
          {
            rootPath: root
          }
        );

        expect(result.purgedRows).toBe(0);
        expect(result.artifactFailures).toBe(1);
        expect(existsSync(outside)).toBe(true);
        expect((await runIds()).has(stray.id)).toBe(true);
        rmSync(outsideDir, { recursive: true, force: true });
      }
    );

    workerTest(
      "the job reports the kept run as partial and carries on with the other tenants",
      async () => {
        const stuck = await seedRun({ expiredHoursAgo: days(5) });
        const fine = await seedRun({
          tenantId: TENANT_SUSPENDED,
          expiredHoursAgo: days(5)
        });

        const result = await runExportsPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-partial" },
          {
            rootPath: root,
            removeArtifact: async (tenantId, path) => {
              if (tenantId === TENANT_A) throw new ExportArtifactPathError();
              const { removeLocalExportArtifact } =
                await import("../../src/modules/reporting/infrastructure/local-export-adapter");

              return removeLocalExportArtifact(root, tenantId, path);
            }
          }
        );

        expect(result.artifactFailures).toBe(1);
        expect((await runIds(TENANT_A)).has(stuck.id)).toBe(true);
        expect((await runIds(TENANT_SUSPENDED)).has(fine.id)).toBe(false);
      }
    );
  });

  describe("legal hold", () => {
    workerTest(
      "a hold on the descriptor keeps both the files and the rows, and the dry run says so",
      async () => {
        const due = await seedRun({ expiredHoursAgo: days(5) });

        await holdOn(TENANT_A, REPORTING_EXPORT_RUNS_LIFECYCLE_KEY);

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          legalHoldGuardPortAdapter,
          { rootPath: root }
        );

        expect(result.skippedForLegalHold).toBe(true);
        expect((await runIds()).has(due.id)).toBe(true);
        expect(existsSync(due.path!)).toBe(true);
        expect(
          await previewExpiredExportRuns(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter
          )
        ).toEqual({ dueRows: 0, skippedForLegalHold: true });
      }
    );

    workerTest(
      "a tenant-wide hold keeps them too, and another tenant is not affected",
      async () => {
        const held = await seedRun({ expiredHoursAgo: days(5) });
        const free = await seedRun({
          tenantId: TENANT_B,
          expiredHoursAgo: days(5)
        });

        await holdOn(TENANT_A, null);

        const result = await runExportsPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-hold" },
          { rootPath: root }
        );

        expect(result.tenantsHeld).toEqual([TENANT_A]);
        expect((await runIds(TENANT_A)).has(held.id)).toBe(true);
        expect((await runIds(TENANT_B)).has(free.id)).toBe(false);
      }
    );
  });

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "an unconditional DELETE removes only the runs past the window, never a live or failed one",
      async () => {
        const live = await seedRun({ expiredHoursAgo: -days(1) });
        const inside = await seedRun({ expiredHoursAgo: days(1) - 1 });
        const failed = await seedRun({
          expiredHoursAgo: null,
          status: "failed"
        });

        await seedRun({ expiredHoursAgo: days(1) + 1 });

        const deleted = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_reporting_export_runs RETURNING id`
        )) as { id: string }[];

        expect(deleted).toHaveLength(1);
        expect(await runIds()).toEqual(
          new Set([live.id, inside.id, failed.id])
        );
      }
    );

    workerTest(
      "even an unconditional DELETE in tenant A's context cannot reach tenant B",
      async () => {
        await seedRun({ expiredHoursAgo: days(5) });

        const bOld = await seedRun({
          tenantId: TENANT_B,
          expiredHoursAgo: days(5)
        });

        await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_reporting_export_runs`
        );

        expect(await runIds(TENANT_B)).toEqual(new Set([bOld.id]));
      }
    );

    test("the worker holds exactly SELECT, INSERT and DELETE on the table, and no UPDATE", async () => {
      const rows = (await getAdminSql()`
        SELECT has_table_privilege('awcms_worker', 'awcms_reporting_export_runs', 'DELETE') AS del,
               has_table_privilege('awcms_worker', 'awcms_reporting_export_runs', 'INSERT') AS ins,
               has_table_privilege('awcms_worker', 'awcms_reporting_export_runs', 'SELECT') AS sel,
               has_any_column_privilege('awcms_worker', 'awcms_reporting_export_runs', 'UPDATE') AS upd
      `) as { del: boolean; ins: boolean; sel: boolean; upd: boolean }[];

      expect(rows[0]).toEqual({ del: true, ins: true, sel: true, upd: false });
    });
  });

  describe("awcms_app cannot delete an export run (Issue #2109, sql/948)", () => {
    test("the app role holds no DELETE, and still SELECT, INSERT and UPDATE", async () => {
      const rows = (await getAdminSql()`
        SELECT has_table_privilege('awcms_app', 'awcms_reporting_export_runs', 'DELETE') AS del,
               has_table_privilege('awcms_app', 'awcms_reporting_export_runs', 'INSERT') AS ins,
               has_table_privilege('awcms_app', 'awcms_reporting_export_runs', 'SELECT') AS sel,
               has_table_privilege('awcms_app', 'awcms_reporting_export_runs', 'UPDATE') AS upd
      `) as { del: boolean; ins: boolean; sel: boolean; upd: boolean }[];

      expect(rows[0]).toEqual({ del: false, ins: true, sel: true, upd: true });
    });

    test("a DELETE as the real app login is refused, for a live run and for one past the floor", async () => {
      const live = await seedRun({ expiredHoursAgo: -days(30) });
      const due = await seedRun({ expiredHoursAgo: days(5) });

      let error: Error & { errno?: unknown };

      try {
        error = (await assertRejected(
          withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            (tx) => tx`DELETE FROM awcms_reporting_export_runs`
          ),
          "the app role deleting export runs"
        )) as typeof error;
      } finally {
        resetDatabaseCircuitBreakerForTests();
      }

      expect(String(error.errno), error.message).toBe("42501");
      expect(await runIds()).toEqual(new Set([live.id, due.id]));
    });
  });

  describe("awcms_app cannot move the retention clock backward (Issue #2091, sql/192)", () => {
    const asApp = (): Bun.SQL => getRuntimeSql();

    async function expiresAt(id: string): Promise<Date | null> {
      const rows = (await getAdminSql()`
        SELECT expires_at FROM awcms_reporting_export_runs WHERE id = ${id}
      `) as { expires_at: Date | null }[];

      return rows[0]!.expires_at;
    }

    /** The statement as the real `awcms_app` login, inside its tenant. */
    function asAppUpdate(
      run: (tx: Bun.SQL) => Promise<unknown>
    ): Promise<unknown> {
      return withTenantOrThrow(asApp(), TENANT_A, (tx) => run(tx));
    }

    async function expectRefused(promise: Promise<unknown>): Promise<void> {
      let error: Error & { errno?: unknown };

      try {
        error = (await assertRejected(
          promise,
          "the app role moving an export run clock backward"
        )) as typeof error;
      } finally {
        resetDatabaseCircuitBreakerForTests();
      }

      expect(String(error.errno), error.message).toBe("23514");
    }

    test("the app role still holds UPDATE on the table (the erasure path needs it)", async () => {
      const rows = (await getAdminSql()`
        SELECT has_table_privilege('awcms_app', 'awcms_reporting_export_runs', 'UPDATE') AS upd
      `) as { upd: boolean }[];

      expect(rows[0]!.upd).toBe(true);
    });

    test("backward: a live run cannot be made due, by a day, by a second, or to the past", async () => {
      const live = await seedRun({ expiredHoursAgo: -days(30) });
      const before = await expiresAt(live.id);

      for (const hours of [days(60), 1, 0]) {
        await expectRefused(
          asAppUpdate(
            (tx) => tx`
              UPDATE awcms_reporting_export_runs
              SET expires_at = expires_at - make_interval(hours => ${hours}::int)
                               - interval '1 second'
              WHERE id = ${live.id}
            `
          )
        );
      }
      await expectRefused(
        asAppUpdate(
          (tx) => tx`
            UPDATE awcms_reporting_export_runs
            SET expires_at = now() - interval '30 days' WHERE id = ${live.id}
          `
        )
      );

      expect(await expiresAt(live.id)).toEqual(before);
    });

    test("backward: the whole statement is refused when ONE row of several would move back", async () => {
      const first = await seedRun({ expiredHoursAgo: -days(30) });
      const second = await seedRun({ expiredHoursAgo: -days(30) });
      const before = [await expiresAt(first.id), await expiresAt(second.id)];

      await expectRefused(
        asAppUpdate(
          (tx) => tx`
            UPDATE awcms_reporting_export_runs
            SET expires_at = expires_at
                             - CASE WHEN id = ${second.id}::uuid
                                    THEN interval '60 days' ELSE interval '0' END
            WHERE id IN (${first.id}, ${second.id})
          `
        )
      );
      expect([await expiresAt(first.id), await expiresAt(second.id)]).toEqual(
        before
      );
    });

    test("NULL: a stamped clock cannot be cleared (it would escape the floor)", async () => {
      const live = await seedRun({ expiredHoursAgo: -days(30) });
      const before = await expiresAt(live.id);

      await expectRefused(
        asAppUpdate(
          (tx) => tx`
            UPDATE awcms_reporting_export_runs
            SET expires_at = NULL WHERE id = ${live.id}
          `
        )
      );
      expect(await expiresAt(live.id)).toEqual(before);
    });

    test("NULL: a failed run (no clock) cannot be stamped in the past, and may be stamped ahead", async () => {
      const failed = await seedRun({ expiredHoursAgo: null, status: "failed" });

      await expectRefused(
        asAppUpdate(
          (tx) => tx`
            UPDATE awcms_reporting_export_runs
            SET expires_at = now() - interval '30 days' WHERE id = ${failed.id}
          `
        )
      );
      expect(await expiresAt(failed.id)).toBeNull();

      await asAppUpdate(
        (tx) => tx`
          UPDATE awcms_reporting_export_runs
          SET expires_at = now() + interval '7 days' WHERE id = ${failed.id}
        `
      );
      expect(await expiresAt(failed.id)).not.toBeNull();
    });

    test("forward and unchanged: the clock may move later or stay, and other columns still update", async () => {
      const live = await seedRun({ expiredHoursAgo: -days(30) });
      const before = (await expiresAt(live.id))!;

      await asAppUpdate(
        (tx) => tx`
          UPDATE awcms_reporting_export_runs
          SET expires_at = expires_at + interval '10 days' WHERE id = ${live.id}
        `
      );
      const extended = (await expiresAt(live.id))!;

      expect(extended.getTime() - before.getTime()).toBe(10 * 86_400_000);

      await asAppUpdate(
        (tx) => tx`
          UPDATE awcms_reporting_export_runs
          SET expires_at = expires_at WHERE id = ${live.id}
        `
      );
      expect(await expiresAt(live.id)).toEqual(extended);

      // The data-subject erasure path severs `requested_by`; it does not name
      // `expires_at`, so the guard does not fire and the clock is untouched.
      await getAdminSql()`
        UPDATE awcms_reporting_export_runs SET requested_by = ${ACTOR}
        WHERE id = ${live.id}
      `;
      await asAppUpdate(
        (tx) => tx`
          UPDATE awcms_reporting_export_runs
          SET requested_by = NULL, error_message = 'severed' WHERE id = ${live.id}
        `
      );

      const rows = (await getAdminSql()`
        SELECT requested_by, error_message, expires_at
        FROM awcms_reporting_export_runs WHERE id = ${live.id}
      `) as {
        requested_by: string | null;
        error_message: string | null;
        expires_at: Date;
      }[];

      expect(rows[0]).toEqual({
        requested_by: null,
        error_message: "severed",
        expires_at: extended
      });
    });

    test("the table owner is outside the guard (like sql/998) and can still move the clock", async () => {
      const live = await seedRun({ expiredHoursAgo: -days(30) });

      await getAdminSql()`
        UPDATE awcms_reporting_export_runs
        SET expires_at = now() - interval '30 days' WHERE id = ${live.id}
      `;
      expect((await expiresAt(live.id))!.getTime()).toBeLessThan(Date.now());
    });

    workerTest(
      "the worker DELETE path is unaffected: a run the app extended is kept, a due one is deleted",
      async () => {
        const extended = await seedRun({ expiredHoursAgo: days(2) });
        const due = await seedRun({ expiredHoursAgo: days(2) });

        // `due` is already past the window as seeded; pull `extended` out of it
        // the only way the runtime role may: forward.
        await asAppUpdate(
          (tx) => tx`
            UPDATE awcms_reporting_export_runs
            SET expires_at = now() + interval '5 days' WHERE id = ${extended.id}
          `
        );

        const result = await purgeExpiredExportRuns(
          asWorker(),
          TENANT_A,
          noHold,
          { rootPath: root }
        );

        expect(result.purgedRows).toBe(1);
        expect(await runIds()).toEqual(new Set([extended.id]));
        expect(existsSync(extended.path!)).toBe(true);
        expect(existsSync(due.path!)).toBe(false);
      }
    );

    test("the migrated trigger satisfies its readiness pin", async () => {
      for (const pin of REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS) {
        expect(
          await pinTriggerFunction(getAdminSql(), pin),
          pin.trigger
        ).toBeNull();
      }
    });
  });

  describe("security:readiness pins", () => {
    const pins = async (statements: string[]): Promise<string[]> => {
      const admin = getAdminSql();

      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];

          for (const pin of REPORTING_EXPORT_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(
              tx as unknown as Bun.SQL,
              pin
            );

            if (finding) found.push(finding);
          }

          throw Object.assign(new Error("rollback"), { found });
        });
      } catch (error) {
        return (error as { found?: string[] }).found ?? [String(error)];
      }

      return [];
    };

    test("the migrated floor satisfies the pin exactly", async () => {
      expect(await pins([])).toEqual([]);
    });

    test("a widened window, a true-OR and a missing policy turn the pin red", async () => {
      const table = "awcms_reporting_export_runs";
      const recreate = (using: string) => [
        `DROP POLICY ${table}_worker_retention_floor ON ${table}`,
        `CREATE POLICY ${table}_worker_retention_floor ON ${table} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (${using})`
      ];

      for (const statements of [
        recreate("expires_at < now() - interval '0 days'"),
        recreate("expires_at < now() - interval '30 days'"),
        recreate("true OR expires_at < now() - interval '1 day'"),
        recreate("expires_at IS NULL OR expires_at < now() - interval '1 day'"),
        [`DROP POLICY ${table}_worker_retention_floor ON ${table}`]
      ]) {
        expect((await pins(statements)).length).toBeGreaterThan(0);
      }
    });
  });
});
