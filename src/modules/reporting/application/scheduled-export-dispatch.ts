/**
 * Scheduled export dispatch (Issue #753) — the body of `bun run
 * reporting:exports:dispatch`. For every `active` tenant, finds every
 * ENABLED scheduled export config whose interval has elapsed since its
 * last export run (`scheduled-export-store.ts`'s `listDueScheduledExports`)
 * and generates a fresh export for it, reusing the EXACT SAME
 * `generateProjectionExport` a manual `POST .../export` API call uses —
 * no separate/divergent scheduled-only code path.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { errorClassOf, fetchActiveTenants } from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import { generateProjectionExport } from "./export-generation";
import { findProjectionDescriptor } from "./projection-directory";
import { listDueScheduledExports } from "./scheduled-export-store";

export type ScheduledExportDispatchResult = {
  /** `partial` when any export or tenant failed (Issue #1970); the job exits non-zero. */
  status: "success" | "partial";
  tenantsChecked: number;
  /** Tenants whose due-export lookup or an export itself THREW; the other tenants were still served. */
  tenantsFailed: number;
  exportsAttempted: number;
  exportsFailed: number;
  /** Error CLASS only, never the message (it can carry personal data or paths). */
  failures: { tenantId: string; errorClass: string }[];
};

type ExportOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

async function settleExport<T>(
  run: () => Promise<T>
): Promise<ExportOutcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function dispatchDueScheduledExports(
  sql: Bun.SQL,
  now: Date = new Date()
): Promise<ScheduledExportDispatchResult> {
  const tenants = await fetchActiveTenants(sql);
  let exportsAttempted = 0;
  let exportsFailed = 0;
  const failures: ScheduledExportDispatchResult["failures"] = [];
  const failedTenantIds = new Set<string>();

  // Issue #1970: one tenant's database error (or a 503 `DATABASE_BUSY`) must
  // not stop the tenants after it. The class is recorded and the loop goes on,
  // like `iterateTenantsInBatches` does for the other jobs.
  const recordFailure = (tenantId: string, error: unknown): void => {
    const errorClass = errorClassOf(error);

    failures.push({ tenantId, errorClass });
    failedTenantIds.add(tenantId);
    log("error", "reporting.scheduled_export_dispatch_failed", {
      moduleKey: "reporting",
      tenantId,
      errorClass
    });
  };

  for (const tenant of tenants) {
    let due: Awaited<ReturnType<typeof listDueScheduledExports>>;

    try {
      due = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => listDueScheduledExports(tx, tenant.id, now),
        { workClass: "maintenance" }
      );
    } catch (error) {
      recordFailure(tenant.id, error);
      continue;
    }

    for (const config of due) {
      const descriptor = findProjectionDescriptor(config.projectionKey);
      if (!descriptor) {
        // A descriptor was removed/renamed since this schedule was
        // created — skip rather than throw, so one stale config never
        // blocks every other tenant's/config's export in the same run.
        continue;
      }

      exportsAttempted += 1;

      // The catch lives in `settleExport`, away from the pool handle: this
      // call opens its own tenant transaction, so a failure here never
      // leaves an enclosing transaction aborted.
      const outcome = await settleExport(() =>
        generateProjectionExport(sql, {
          tenantId: tenant.id,
          descriptor,
          format: config.format,
          scheduledExportId: config.id,
          requestedBy: null
        })
      );

      if (!outcome.ok) {
        exportsFailed += 1;
        recordFailure(tenant.id, outcome.error);
      } else if (outcome.value.status === "failed") {
        exportsFailed += 1;
      }
    }
  }

  return {
    status:
      exportsFailed > 0 || failedTenantIds.size > 0 ? "partial" : "success",
    tenantsChecked: tenants.length,
    tenantsFailed: failedTenantIds.size,
    exportsAttempted,
    exportsFailed,
    failures
  };
}
