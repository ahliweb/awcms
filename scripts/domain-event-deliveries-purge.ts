/**
 * domain-event-deliveries-purge.ts — `bun run domain-events:deliveries:purge`.
 *
 * Issue #468, ADR-0072. Internal worker entrypoint — not exposed over HTTP, run
 * on a schedule. Drives
 * `src/modules/domain-event-runtime/application/delivery-retention-purge.ts`
 * per tenant in bounded batches until a pass deletes nothing or
 * `MAX_PASSES_PER_TENANT` is hit, the same safety bound the three sibling
 * purges use.
 *
 * Like those jobs, this one does NOT go through `runJob`
 * (`src/lib/jobs/job-runner.ts`), so it has no advisory lock, no `JobResult`
 * telemetry, and no cooperative cancellation — schedule it from ONE cron entry.
 *
 * `--dry-run` for the same reason `email:queue:purge` has one: this table has
 * accumulated since `sql/009` with no retention at all, so the FIRST run on a
 * live deployment is the largest delete this job will ever do, against rows
 * nobody has counted. It is also the table where a surprise is most likely —
 * one row per (event x consumer), so its size is a product, not a sum.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  DELIVERY_DEFAULT_RETENTION_DAYS,
  purgeSettledDeliveries,
  resolveDeliveryRetentionCutoff
} from "../src/modules/domain-event-runtime/application/delivery-retention-purge";

const MAX_PASSES_PER_TENANT = 50;

type TenantRow = { id: string };
type CountRow = { total: number };

/**
 * Counts what a real run WOULD delete, with the same three predicates.
 *
 * Deliberately re-states them rather than sharing a fragment: a preview that
 * can disagree with the delete is worse than no preview, and this repo has no
 * shared SQL builder to make the two provably identical.
 * `tests/domain-event-deliveries-purge.test.ts` pins them against each other.
 */
async function previewTenant(
  sql: Bun.SQL,
  tenantId: string,
  now: Date
): Promise<number> {
  const cutoff = resolveDeliveryRetentionCutoff(
    now,
    DELIVERY_DEFAULT_RETENTION_DAYS
  );

  const rows = (await sql`
    SELECT count(*)::int AS total
    FROM awcms_domain_event_deliveries d
    WHERE d.tenant_id = ${tenantId}
      AND d.status IN ('delivered', 'skipped')
      AND d.updated_at < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM awcms_domain_event_replays r
        WHERE r.original_delivery_id = d.id
           OR r.replay_delivery_id = d.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_domain_event_deliveries child
        WHERE child.replay_of_delivery_id = d.id
      )
  `) as CountRow[];

  return rows[0]?.total ?? 0;
}

export type DeliveryPurgeRunTotals = {
  tenants: number;
  rows: number;
  failedTenants: number;
};

/**
 * One scheduled run over every tenant, in a fixed order. A tenant whose pass
 * throws is counted and the others still run (Issue #1694): this job is the
 * precondition of `domain-events:events:purge`, so a tenant that always fails
 * must not stop the tenants after it, differently each day, and leave their
 * events and payloads in place. The caller turns `failedTenants > 0` into a
 * non-zero exit. `purge` and `preview` are injectable for the unit test only.
 */
export async function purgeDeliveriesForAllTenants(
  sql: Bun.SQL,
  correlationId: string,
  options: {
    dryRun?: boolean;
    now?: Date;
    purge?: (sql: Bun.SQL, tenantId: string) => Promise<{ purgedRows: number }>;
    preview?: (sql: Bun.SQL, tenantId: string, now: Date) => Promise<number>;
  } = {}
): Promise<DeliveryPurgeRunTotals> {
  const now = options.now ?? new Date();
  const purge =
    options.purge ??
    ((client: Bun.SQL, tenantId: string) =>
      purgeSettledDeliveries(client, tenantId, legalHoldGuardPortAdapter, {
        correlationId
      }));
  const preview = options.preview ?? previewTenant;
  // EVERY tenant, not only active ones (Issue #1694): the event purge
  // (`domain-events:events:purge`) can delete an event only once its
  // deliveries are gone, so a delivery sweep that skipped suspended tenants
  // would pin their events, and their payloads, forever. Ordered, so a failing
  // tenant is the same one every day.
  const tenants = (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as TenantRow[];
  const totals: DeliveryPurgeRunTotals = {
    tenants: tenants.length,
    rows: 0,
    failedTenants: 0
  };

  for (const tenant of tenants) {
    try {
      if (options.dryRun) {
        // No `withTenantOrThrow`, and therefore no RLS session variable: this
        // runs as `awcms_worker`, which the policies bind, and the query above
        // carries its own `tenant_id = ?`. Counting is the one operation where
        // that is enough — it writes nothing.
        totals.rows += await preview(sql, tenant.id, now);
        continue;
      }

      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        const result = await purge(sql, tenant.id);

        totals.rows += result.purgedRows;

        if (result.purgedRows === 0) break;
      }
    } catch (error) {
      // tx-swallow-ok: `sql` here is the pooled client, not a transaction:
      // each tenant pass opens and finishes its own transaction inside the
      // purge (withTenantOrThrow), so a failed tenant has already rolled back
      // and the next tenant starts clean.
      totals.failedTenants += 1;
      logScriptFailure(
        "domain-events:deliveries:purge tenant pass FAILED",
        error
      );
    }
  }

  return totals;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const sql = getWorkerDatabaseClient();
  const correlationId = crypto.randomUUID();

  try {
    const totals = await purgeDeliveriesForAllTenants(sql, correlationId, {
      dryRun
    });

    console.log(
      `domain-events:deliveries:purge ${dryRun ? "DRY RUN" : "complete"} — ` +
        `correlationId=${correlationId} tenants=${totals.tenants} ` +
        `rows=${totals.rows} failedTenants=${totals.failedTenants}`
    );

    // A tenant that failed is a failed run: the scheduler must see it.
    if (totals.failedTenants > 0) process.exitCode = 1;
  } catch (error) {
    // tx-swallow-ok: The handle here is a pooled client, not a transaction
    // (each statement autocommits), so a caught failure leaves nothing
    // aborted.
    logScriptFailure("domain-events:deliveries:purge FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
