/**
 * sync-retention-purge.ts — `bun run sync:retention:purge`.
 *
 * Issue #1695 (sub-issue of epic #1397), owner decisions of 6 and 10 December
 * 2026, class "Antrean/arsip". Scheduled worker entrypoint for
 * `purgeSyncInbox` and `purgeSyncConflicts`
 * (`src/modules/sync-storage/application/sync-retention-purge.ts`):
 *
 *   - `awcms_sync_inbox` rows are deleted 90 days after `received_at`, processed
 *     or not;
 *   - `awcms_sync_conflicts` rows are deleted 90 days after `resolved_at`, only
 *     when `resolved`; an open conflict is never deleted.
 *
 * ## Which tenants
 *
 * EVERY tenant, whatever its `status`. The owner's class policy has no
 * tenant-status exception, so an `inactive` or `suspended` tenant's expired rows
 * are purged like any other's (the `status = 'active'` filter that some older
 * jobs carry is Issue #1939, and is deliberately not copied here).
 * `awcms_tenants` has no RLS and `awcms_worker` may SELECT it, so the plain
 * query is safe. A tenant under a legal hold (tenant-wide or on a
 * `sync_storage` descriptor) is skipped per table by the shared guard.
 *
 * ## Failure isolation
 *
 * One tenant's failure does not stop the tenants after it, and one table's
 * failure does not stop the other table: the two tables run as separate
 * passes, each through `iterateTenantsInBatches` (error class only, never the
 * message). Any failure makes the run `partial` and the exit code non-zero, so
 * the scheduler sees it. A tenant that hit the pass cap with work left is named
 * and also makes the run `partial`.
 *
 * ## First run
 *
 * Both clocks are facts already in the past, so the FIRST run deletes the whole
 * expired backlog at once and irreversibly. Run `--dry-run` first (it counts
 * with the same predicates and the same legal-hold question, and writes
 * nothing). The module registers the job `review-before-first-run`.
 *
 * Built on the shared job runner (`src/lib/jobs/job-runner.ts`): advisory lock,
 * timeout, SIGTERM/SIGINT-aware cancellation, JSON telemetry, exit code. Pure
 * PostgreSQL, safe in offline/LAN deployments.
 *
 * ## The role it needs (audit L-1 of PR #1951)
 *
 * It REQUIRES `WORKER_DATABASE_URL` and the `awcms_worker` role (`sql/990`):
 * `main()` refuses to start otherwise (`assertSyncRetentionWorkerRole`).
 * `getWorkerDatabaseClient()` falls back to `DATABASE_URL` when
 * `WORKER_DATABASE_URL` is unset, and that is `awcms_app`, which has no DELETE
 * on these tables (`sql/991`), so every pass would fail `permission denied`;
 * and if that URL were the table owner or a superuser the RESTRICTIVE floor of
 * `sql/990` would not apply at all. Failing at start says so once, in a
 * sentence, instead of as a `partial` run with a pass failure per tenant.
 */
import {
  assertConnectedAsDedicatedRole,
  getWorkerDatabaseClient
} from "../src/lib/database/client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry,
  type JobContext
} from "../src/lib/jobs/job-runner";
import {
  errorClassOf,
  iterateTenantsInBatches,
  type TenantBatchFailure,
  type TenantRow
} from "../src/lib/jobs/batching";
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import { log } from "../src/lib/logging/logger";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import type { LegalHoldGuardPort } from "../src/modules/_shared/ports/legal-hold-guard-port";
import {
  SYNC_RETENTION_DAYS,
  previewSyncRetention,
  purgeSyncConflicts,
  purgeSyncInbox
} from "../src/modules/sync-storage/application/sync-retention-purge";

/**
 * Start-up check: this connection must be `awcms_worker` in both senses
 * (session and current user), neither superuser nor BYPASSRLS, a member of no
 * other role. Throws a message that names roles only, never a connection string.
 */
export async function assertSyncRetentionWorkerRole(
  sql: Bun.SQL
): Promise<void> {
  await assertConnectedAsDedicatedRole(
    sql,
    "awcms_worker",
    "sync:retention:purge"
  ).catch((error: unknown) => {
    throw new Error(
      `${safeErrorDetail(error)} Set WORKER_DATABASE_URL to the awcms_worker login (sql/022, sql/990): without it the client falls back to DATABASE_URL, which has no DELETE on the sync tables, or bypasses the retention floor.`
    );
  });
}

/** Every tenant, whatever its status. See the header: no `status` predicate on purpose. */
export async function fetchAllTenants(sql: Bun.SQL): Promise<TenantRow[]> {
  return (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as TenantRow[];
}

export type SyncRetentionPurgeOptions = {
  /** Per-pass row limit; tests use a tiny value to force several bounded passes. */
  batchLimit?: number;
  /** Pass cap per tenant and table; tests use a small value to force `partial`. */
  maxPasses?: number;
  /**
   * Test seam only: defaults to the shared adapter, the one every other sweep
   * uses (so the legal-hold race of Issue #1938 is closed for this job by the
   * fix of that adapter, not by a bespoke check here). `main()` never passes it.
   */
  legalHoldGuard?: LegalHoldGuardPort;
};

export type SyncRetentionPurgeResult = {
  tenantsChecked: number;
  inboxRowsDeleted: number;
  conflictRowsDeleted: number;
  /** Tenants per table where a legal hold stopped the purge. */
  inboxTenantsHeld: string[];
  conflictTenantsHeld: string[];
  /** Tenants whose pass for one table THREW, named with the table. */
  failed: (TenantBatchFailure & {
    table: "inbox" | "conflicts" | "preview";
  })[];
  /** Tenants that hit the pass cap with rows still due. The next run continues them. */
  tenantsWithBacklog: { tenantId: string; table: "inbox" | "conflicts" }[];
};

export async function runSyncRetentionPurge(
  sql: Bun.SQL,
  ctx: Pick<JobContext, "dryRun" | "correlationId"> &
    Partial<Pick<JobContext, "signal">>,
  options: SyncRetentionPurgeOptions = {}
): Promise<SyncRetentionPurgeResult> {
  const tenants = await fetchAllTenants(sql);
  const guard = options.legalHoldGuard ?? legalHoldGuardPortAdapter;
  const result: SyncRetentionPurgeResult = {
    tenantsChecked: tenants.length,
    inboxRowsDeleted: 0,
    conflictRowsDeleted: 0,
    inboxTenantsHeld: [],
    conflictTenantsHeld: [],
    failed: [],
    tenantsWithBacklog: []
  };

  if (ctx.dryRun) {
    for (const tenant of tenants) {
      if (ctx.signal?.aborted) break;

      try {
        const preview = await previewSyncRetention(sql, tenant.id, guard);

        result.inboxRowsDeleted += preview.inboxRows;
        result.conflictRowsDeleted += preview.conflictRows;
        if (preview.inboxSkippedForLegalHold) {
          result.inboxTenantsHeld.push(tenant.id);
        }
        if (preview.conflictsSkippedForLegalHold) {
          result.conflictTenantsHeld.push(tenant.id);
        }
      } catch (error) {
        // tx-swallow-ok: `sql` is the pooled worker client; the preview ran in
        // its own transaction inside `withTenantOrThrow`, which has already
        // rolled back, so the next tenant starts clean.
        const errorClass = errorClassOf(error);

        result.failed.push({
          tenantId: tenant.id,
          errorClass,
          table: "preview"
        });
        log("error", "sync_retention.preview_failed", {
          tenantId: tenant.id,
          errorClass
        });
      }
    }

    return result;
  }

  const tables = [
    {
      table: "inbox" as const,
      run: (tenantId: string) =>
        purgeSyncInbox(sql, tenantId, guard, {
          batchLimit: options.batchLimit,
          correlationId: ctx.correlationId
        })
    },
    {
      table: "conflicts" as const,
      run: (tenantId: string) =>
        purgeSyncConflicts(sql, tenantId, guard, {
          batchLimit: options.batchLimit,
          correlationId: ctx.correlationId
        })
    }
  ];

  for (const { table, run } of tables) {
    const held: string[] = [];
    const outcome = await iterateTenantsInBatches(
      sql,
      async (tenantId) => {
        const pass = await run(tenantId);

        if (pass.skippedForLegalHold) {
          if (!held.includes(tenantId)) held.push(tenantId);
        }

        return { count: pass.purgedRows };
      },
      { tenants, signal: ctx.signal, maxPasses: options.maxPasses }
    );

    if (table === "inbox") {
      result.inboxRowsDeleted = outcome.totalCount;
      result.inboxTenantsHeld = held;
    } else {
      result.conflictRowsDeleted = outcome.totalCount;
      result.conflictTenantsHeld = held;
    }

    for (const failure of outcome.failedTenants) {
      result.failed.push({ ...failure, table });
    }

    for (const [tenantId, tenantOutcome] of outcome.perTenant) {
      if (tenantOutcome.hitPassLimit) {
        result.tenantsWithBacklog.push({ tenantId, table });
      }
    }
  }

  return result;
}

async function main() {
  const sql = getWorkerDatabaseClient();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    // Refuses to start as anything but awcms_worker. The rejection reaches the
    // entry point below, which prints it (roles only) and exits non-zero.
    await assertSyncRetentionWorkerRole(sql);

    const result = await runJob(
      {
        name: "sync:retention:purge",
        description:
          "Deletes sync inbox rows 90 days after received_at and resolved sync conflicts 90 days after resolved_at (open conflicts never) for every tenant, whatever its status.",
        handler: async (ctx) => {
          const purge = await runSyncRetentionPurge(sql, ctx);
          const failed = purge.failed.length > 0;
          const backlog = purge.tenantsWithBacklog.length > 0;

          console.log(
            `sync:retention:purge ${ctx.dryRun ? "DRY RUN" : "complete"} — ` +
              `correlationId=${ctx.correlationId} retentionDays=${SYNC_RETENTION_DAYS} ` +
              `tenants=${purge.tenantsChecked} ` +
              `inbox=${purge.inboxRowsDeleted} conflicts=${purge.conflictRowsDeleted} ` +
              `legalHoldSkipped=${purge.inboxTenantsHeld.length + purge.conflictTenantsHeld.length}` +
              (ctx.dryRun ? " (dry-run: nothing was deleted)" : "") +
              (failed
                ? ` (FAILED for ${purge.failed.length} tenant pass(es); data past retention is STILL HELD for: ${purge.failed
                    .map((f) => `${f.tenantId}/${f.table}`)
                    .join(", ")})`
                : "") +
              (backlog
                ? ` (${purge.tenantsWithBacklog.length} tenant pass(es) hit the pass cap with work remaining; the next run continues them: ${purge.tenantsWithBacklog
                    .map((b) => `${b.tenantId}/${b.table}`)
                    .join(", ")})`
                : "")
          );

          return {
            status: failed || backlog ? "partial" : "success",
            itemCounts: {
              tenantsChecked: purge.tenantsChecked,
              inboxRows: purge.inboxRowsDeleted,
              conflictRows: purge.conflictRowsDeleted,
              tenantsHeld:
                purge.inboxTenantsHeld.length +
                purge.conflictTenantsHeld.length,
              failedPasses: purge.failed.length,
              tenantsWithBacklog: purge.tenantsWithBacklog.length
            },
            detail: failed
              ? `${purge.failed.length} tenant pass(es) failed (error class logged, no message)`
              : backlog
                ? `${purge.tenantsWithBacklog.length} tenant pass(es) hit the pass cap with work remaining`
                : undefined
          };
        }
      },
      { sql, dryRun: cliOptions.dryRun }
    );

    printJobTelemetry(result);
    await writeJobTelemetry(result, cliOptions.jsonOutputPath);

    if (!isJobResultOk(result)) {
      console.error(formatJobOutcomeLine(result));
    }

    applyJobExitCode(result);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(safeErrorDetail(error));
    process.exitCode = 1;
  });
}
