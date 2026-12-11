/**
 * domain-event-events-purge.ts — `bun run domain-events:events:purge`.
 *
 * Issue #1694 (epic #1397, owner decision of 10 December 2026). Internal worker
 * entrypoint — not exposed over HTTP, run on a schedule. Drives
 * `src/modules/domain-event-runtime/application/event-retention-purge.ts` per
 * tenant in bounded batches until a pass deletes nothing or
 * `MAX_PASSES_PER_TENANT` is hit.
 *
 * Schedule it AFTER `domain-events:deliveries:purge` (03:25; this one runs at
 * 03:50): an event is eligible only once no delivery names it. The two are
 * separate jobs rather than one chained script so each keeps its own flock and
 * its own failure exit code; the order is not a correctness dependency (an event
 * whose deliveries have not been purged yet is simply kept until tomorrow).
 *
 * EVERY tenant, not only `status = 'active'`: a suspended or inactive tenant's
 * events age exactly like anyone else's, and the owner's retention class has no
 * tenant-status exception (this is the gap `comments:retention` has, #1939). A
 * tenant under a legal hold on `domain_event_runtime.events` is counted and
 * skipped. A tenant whose pass throws is counted and the others still run; any
 * failed tenant makes the exit code non-zero so the scheduler sees it.
 *
 * Like the delivery purge this does NOT go through `runJob`, so it has no
 * advisory lock: schedule it from ONE cron entry (the crontab wraps it in
 * flock). `--dry-run` counts what a real run would delete and writes nothing.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  previewSettledDomainEvents,
  purgeSettledDomainEvents,
  type PurgeSettledDomainEventsResult
} from "../src/modules/domain-event-runtime/application/event-retention-purge";
import { SYNC_REPLICABLE_EVENT_TYPES } from "../src/modules/sync-storage/domain/sync-replication";

const MAX_PASSES_PER_TENANT = 50;

type TenantRow = { id: string };

export type EventPurgeRunTotals = {
  tenants: number;
  rows: number;
  heldTenants: number;
  failedTenants: number;
};

/**
 * One scheduled run over every tenant. `purge` and `preview` are injectable for
 * the unit test only.
 */
export async function purgeEventsForAllTenants(
  sql: Bun.SQL,
  correlationId: string,
  options: {
    dryRun?: boolean;
    purge?: (
      sql: Bun.SQL,
      tenantId: string
    ) => Promise<PurgeSettledDomainEventsResult>;
    preview?: (sql: Bun.SQL, tenantId: string) => Promise<number>;
  } = {}
): Promise<EventPurgeRunTotals> {
  const replicableEventTypes = SYNC_REPLICABLE_EVENT_TYPES;
  const purge =
    options.purge ??
    ((client: Bun.SQL, tenantId: string) =>
      purgeSettledDomainEvents(client, tenantId, legalHoldGuardPortAdapter, {
        correlationId,
        replicableEventTypes
      }));
  const preview =
    options.preview ??
    ((client: Bun.SQL, tenantId: string) =>
      previewSettledDomainEvents(client, tenantId, { replicableEventTypes }));
  // EVERY tenant: a suspended tenant's history ages too (see the header).
  // Ordered, so a tenant that always fails is the same one every day.
  const tenants = (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as TenantRow[];
  const totals: EventPurgeRunTotals = {
    tenants: tenants.length,
    rows: 0,
    heldTenants: 0,
    failedTenants: 0
  };

  for (const tenant of tenants) {
    try {
      if (options.dryRun) {
        totals.rows += await preview(sql, tenant.id);
        continue;
      }

      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        const result = await purge(sql, tenant.id);

        totals.rows += result.purgedRows;

        if (result.held) {
          totals.heldTenants += 1;
          break;
        }

        if (result.purgedRows === 0) break;
      }
    } catch (error) {
      // tx-swallow-ok: `sql` here is the pooled client, not a transaction:
      // each tenant pass opens and finishes its own transaction inside the
      // purge (withTenantOrThrow), so a failed tenant has already rolled back
      // and the next tenant starts clean.
      totals.failedTenants += 1;
      logScriptFailure("domain-events:events:purge tenant pass FAILED", error);
    }
  }

  return totals;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const sql = getWorkerDatabaseClient();
  const correlationId = crypto.randomUUID();

  try {
    const totals = await purgeEventsForAllTenants(sql, correlationId, {
      dryRun
    });

    console.log(
      `domain-events:events:purge ${dryRun ? "DRY RUN" : "complete"} — ` +
        `correlationId=${correlationId} tenants=${totals.tenants} ` +
        `rows=${totals.rows} heldTenants=${totals.heldTenants} ` +
        `failedTenants=${totals.failedTenants}`
    );

    // A tenant that failed is a failed run: the scheduler must see it.
    if (totals.failedTenants > 0) process.exitCode = 1;
  } catch (error) {
    // tx-swallow-ok: `sql` here is the pooled client, not a transaction; every
    // tenant pass committed or rolled back on its own before this point.
    logScriptFailure("domain-events:events:purge FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
