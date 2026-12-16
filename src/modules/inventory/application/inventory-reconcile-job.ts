/**
 * The scheduled, SLICED reconciliation of the stock ledger for `inventory`
 * (Issue #2098, ADR-0126; owner decision of 2026-12-16 on the research note
 * `docs/research/inventory-reconcile-cost-2026-12-16.md`):
 * `inventory:balances:reconcile`.
 *
 * ## What it does
 *
 * Proves `balance.on_hand == SUM(quantity_delta)` for every stock location of
 * every active tenant, ONE LOCATION AT A TIME, and stores the verdict of each
 * location in `awcms_inventory_reconciliation_verdicts` so the whole-tenant
 * proof no longer has to fit inside one HTTP request and its 15 s statement
 * timeout. Each slice is its own short tenant transaction and its own bounded
 * statement, so the cost of a step is the size of ONE location and a
 * slow or failing location cannot hold a connection (or the rest of the tenant)
 * hostage.
 *
 * ## The cursor is the staleness of the stored verdicts
 *
 * Nothing about the position of a run is kept anywhere. Each step asks the
 * database for the location whose verdict is OLDEST (never verified first, then
 * least recently verified) that this run has not already attempted. A run that
 * is cut short (the pass bound, a timeout, SIGTERM) therefore resumes exactly
 * where the data says on the next tick, with no state to corrupt or to reset,
 * and a location that keeps failing is added to the run's own skip list so it
 * cannot starve the others.
 *
 * ## It never alters the ledger, and it cannot forge a verdict
 *
 * Read-only against the ledger. The only thing written is the verdict row, and
 * only by the two narrow SECURITY DEFINER functions of `sql/950`: the worker
 * holds NO privilege on the ledger or on the verdict table (the payroll
 * boundary of #978/#1014 stands), and every figure stored is computed inside
 * the function from the ledger, never taken from the caller.
 *
 * ## Drift is a finding, not a job failure
 *
 * A location whose balances disagree with the ledger is exactly what this job
 * exists to find. It is recorded (and logged at `warning`, with the location and
 * the count, never the keys), counted in the telemetry, and the run is still a
 * success: the job did its work. `status: "partial"` is reserved for a run that
 * did NOT finish its work (a slice or tenant failed, the pass bound was hit or
 * the run was cancelled). The repair is `POST .../balances/rebuild`, a
 * separate, audited, operator-triggered action.
 *
 * ## Active tenants only
 *
 * Reconciliation jobs walk `fetchActiveTenants` (see `batching.ts`): a
 * suspended tenant takes no postings, so its ledger cannot start to drift, and
 * its last verdict (with its age) stands until it is reactivated.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  fetchActiveTenants,
  iterateTenantsInBatches,
  errorClassOf,
  type BatchPassResult,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import { log } from "../../../lib/logging/logger";

/**
 * Locations proven per tenant per run. Beyond it the run reports `partial` and
 * the next tick continues with the stalest verdicts. No tenant names this many
 * stock locations today; the bound exists so a pathological one cannot make a
 * single scheduled run unbounded.
 */
export const RECONCILE_JOB_MAX_LOCATIONS_PER_TENANT = 200;

export type LocationVerdict = {
  locationId: string;
  checkedKeys: number;
  driftCount: number;
  driftTruncated: boolean;
  negativeUnderForbid: number;
  durationMs: number;
  checkedAt: Date | string;
  /** `false` for a dry run, or when a NEWER stored verdict was kept (the proof that started later wins). */
  recorded: boolean;
};

type VerdictRow = {
  r_location_id: string;
  r_checked_keys: number;
  r_drift_count: number;
  r_drift_truncated: boolean;
  r_negative_under_forbid: number;
  r_duration_ms: number;
  r_checked_at: Date | string;
  r_recorded: boolean;
};

/**
 * The location whose stored verdict is oldest, excluding `skip`; `null` when
 * none is left. Read-only; the `awcms_worker` role can EXECUTE it (sql/950).
 */
export async function pickNextLocation(
  tx: Bun.SQL,
  tenantId: string,
  skip: readonly string[]
): Promise<string | null> {
  // The ids travel as one comma-joined text and are split back in SQL, the
  // repo's established way to pass a uuid list (an empty list is `{}`).
  const list = skip.join(",");
  const rows = (await tx`
    SELECT awcms_inventory_reconcile_pick_location(
      ${tenantId}::uuid,
      string_to_array(${list}::text, ',')::uuid[]
    ) AS location_id
  `) as { location_id: string | null }[];

  return rows[0]?.location_id ?? null;
}

/**
 * Proves one location and, when `record` is true, stores the verdict. The
 * function computes every figure itself from the ledger; the arguments name
 * only WHAT to prove and WHETHER to keep the answer.
 */
export async function reconcileLocationSlice(
  tx: Bun.SQL,
  tenantId: string,
  locationId: string,
  record: boolean
): Promise<LocationVerdict> {
  const rows = (await tx`
    SELECT * FROM awcms_inventory_reconcile_location(
      ${tenantId}::uuid, ${locationId}::uuid, ${record}::boolean
    )
  `) as VerdictRow[];
  const row = rows[0];

  if (!row) {
    throw new Error("awcms_inventory_reconcile_location returned no row.");
  }

  return {
    locationId: row.r_location_id,
    checkedKeys: Number(row.r_checked_keys),
    driftCount: Number(row.r_drift_count),
    driftTruncated: row.r_drift_truncated,
    negativeUnderForbid: Number(row.r_negative_under_forbid),
    durationMs: Number(row.r_duration_ms),
    checkedAt: row.r_checked_at,
    recorded: row.r_recorded
  };
}

export type FailedSlice = {
  tenantId: string;
  locationId: string;
  errorClass: string;
};

export type InventoryReconcileResult = {
  tenantsChecked: number;
  locationsChecked: number;
  locationsConsistent: number;
  locationsWithDrift: number;
  /** Proofs whose result was NOT stored because a newer verdict was already there (two overlapping runs); not counted in `locationsChecked`. */
  locationsSuperseded: number;
  /** Sum of the per-location drift counts (each capped at 500). */
  driftKeys: number;
  negativeUnderForbid: number;
  /** Slices whose proof threw (statement timeout, database error). Error class only, never a message. */
  failedSlices: FailedSlice[];
  /** Tenants whose pass threw outside any one slice (`iterateTenantsInBatches`). */
  failedTenants: TenantBatchFailure[];
  /** Tenants that still had unattempted locations when the per-run bound was hit. */
  tenantsHitPassLimit: string[];
  aborted: boolean;
};

export type InventoryReconcileOptions = {
  /** Per-tenant, per-run bound on locations; tests lower it. Defaults to {@link RECONCILE_JOB_MAX_LOCATIONS_PER_TENANT}. */
  maxLocationsPerTenant?: number;
};

export async function runInventoryReconciliation(
  sql: Bun.SQL,
  ctx: Pick<JobContext, "dryRun" | "correlationId"> &
    Partial<Pick<JobContext, "signal">>,
  options: InventoryReconcileOptions = {}
): Promise<InventoryReconcileResult> {
  const tally = {
    locationsChecked: 0,
    locationsConsistent: 0,
    locationsWithDrift: 0,
    locationsSuperseded: 0,
    driftKeys: 0,
    negativeUnderForbid: 0
  };
  const failedSlices: FailedSlice[] = [];
  // The ids this run has already attempted, per tenant: success or failure, so
  // a location is proven once per run and a failing one cannot be re-picked.
  const attempted = new Map<string, string[]>();

  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId): Promise<BatchPassResult> => {
      const skip = attempted.get(tenantId) ?? [];
      attempted.set(tenantId, skip);

      const locationId = await withTenantOrThrow(
        sql,
        tenantId,
        (tx) => pickNextLocation(tx, tenantId, skip),
        { workClass: "maintenance" }
      );

      if (locationId === null) {
        return { count: 0 };
      }

      // Marked BEFORE the proof: if it throws, this run moves on.
      skip.push(locationId);

      try {
        const verdict = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) => reconcileLocationSlice(tx, tenantId, locationId, !ctx.dryRun),
          { workClass: "maintenance" }
        );

        if (!ctx.dryRun && !verdict.recorded) {
          tally.locationsSuperseded += 1;

          return { count: 1 };
        }

        tally.locationsChecked += 1;
        tally.negativeUnderForbid += verdict.negativeUnderForbid;

        if (verdict.driftCount === 0) {
          tally.locationsConsistent += 1;
        } else {
          tally.locationsWithDrift += 1;
          tally.driftKeys += verdict.driftCount;
          // Counts and ids only: the keys are on the stored verdict, behind
          // the reconcile permission, not in a log line.
          log("warning", "inventory.reconcile.drift_detected", {
            tenantId,
            locationId,
            driftCount: verdict.driftCount,
            driftTruncated: verdict.driftTruncated,
            correlationId: ctx.correlationId
          });
        }
      } catch (error) {
        const errorClass = errorClassOf(error);

        failedSlices.push({ tenantId, locationId, errorClass });
        log("error", "inventory.reconcile.slice_failed", {
          tenantId,
          locationId,
          errorClass,
          correlationId: ctx.correlationId
        });
      }

      return { count: 1 };
    },
    {
      tenants: await fetchActiveTenants(sql),
      signal: ctx.signal,
      maxPasses:
        options.maxLocationsPerTenant ?? RECONCILE_JOB_MAX_LOCATIONS_PER_TENANT
    }
  );

  // `hitPassLimit` is also true when the bound happened to equal the number of
  // locations. Only a tenant that STILL has an unattempted location is reported:
  // asking the database is exact, and a failed probe is reported conservatively.
  const tenantsHitPassLimit: string[] = [];

  for (const [tenantId, value] of outcome.perTenant.entries()) {
    if (!value.hitPassLimit) {
      continue;
    }

    try {
      const remaining = await withTenantOrThrow(
        sql,
        tenantId,
        (tx) => pickNextLocation(tx, tenantId, attempted.get(tenantId) ?? []),
        { workClass: "maintenance" }
      );

      if (remaining !== null) {
        tenantsHitPassLimit.push(tenantId);
      }
    } catch {
      tenantsHitPassLimit.push(tenantId);
    }
  }

  return {
    tenantsChecked: outcome.tenants.length,
    ...tally,
    failedSlices,
    failedTenants: outcome.failedTenants,
    tenantsHitPassLimit,
    aborted: outcome.aborted
  };
}
