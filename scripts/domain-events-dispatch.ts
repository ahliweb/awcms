/**
 * domain-events-dispatch.ts — `bun run domain-events:dispatch`.
 *
 * Internal worker entrypoint for `dispatchDomainEventsForTenant`
 * (`src/modules/domain-event-runtime/application/dispatch-domain-events.ts`)
 * — intended to run on a schedule (cron/systemd timer/k8s CronJob), not
 * exposed over HTTP, same "trusted internal worker" convention every other
 * dispatcher script in this repo uses.
 *
 * Built on the shared worker runner (`src/lib/jobs/job-runner.ts`) —
 * advisory lock (a second concurrent invocation safely skips), timeout +
 * SIGTERM/SIGINT cancellation, `--dry-run`, `--json-output=<path>`, and JSON
 * telemetry all come from `runJob` without this file reimplementing any of
 * it.
 *
 * `iterateTenantsInBatches` (`src/lib/jobs/batching.ts`) generalizes the
 * per-tenant bounded-pass loop: `dispatchDomainEventsForTenant` already
 * returns `{ count }` (the number of deliveries claimed this pass), so a
 * tenant with a large backlog gets multiple passes in one run (bounded by
 * `DEFAULT_MAX_PASSES`) until its backlog is drained or the safety bound is
 * hit.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import {
  fetchActiveTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../src/lib/jobs/batching";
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
  emailRecipientRingPreflightRefusal,
  installEmailRecipientRingFromEnv
} from "../src/modules/email/domain/email-recipient-ring-env";
import {
  collectDomainEventBacklogRows,
  dispatchDomainEventsForTenant,
  flushDomainEventBacklogGauges,
  foldDomainEventBacklogRows,
  type DomainEventBacklogAggregate,
  type DomainEventBacklogRow,
  type DispatchDomainEventsResult
} from "../src/modules/domain-event-runtime/application/dispatch-domain-events";

export type DomainEventsDispatchOptions = {
  /** Forwarded to `dispatchDomainEventsForTenant`'s own `limit` (defaults to 25 there). Exposed here so tests can force small batches deterministically. */
  limit?: number;
  now?: Date;
  /** Forwarded to `iterateTenantsInBatches`'s own `maxPasses` (defaults to 50). */
  maxPasses?: number;
};

export type DomainEventsDispatchRunResult = DispatchDomainEventsResult & {
  tenantsChecked: number;
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
};

/**
 * Core logic, extracted from `main()` so it can be exercised directly
 * without spawning a subprocess. `--dry-run` is a true read-only preview
 * here — `dispatchDomainEventsForTenant` performs real DB writes (claim +
 * handler + finalize is one atomic unit), so `dryRun` short-circuits to a
 * plain backlog count instead of calling it at all.
 */
export async function runDomainEventsDispatch(
  sql: Bun.SQL,
  ctx: Pick<JobContext, "dryRun" | "correlationId"> &
    Partial<Pick<JobContext, "signal">>,
  options: DomainEventsDispatchOptions = {}
): Promise<DomainEventsDispatchRunResult> {
  const now = options.now ?? new Date();

  if (ctx.dryRun) {
    const tenants = await fetchActiveTenants(sql);

    return {
      tenantsChecked: tenants.length,
      claimed: 0,
      consumersProcessed: 0,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
      skipped: 0,
      tenantsHitPassLimit: [],
      failedTenants: []
    };
  }

  // Issue #1412: keep each tenant's LATEST backlog snapshot (a tenant takes
  // several passes) and fold them once at the end, so the gauges are a
  // cross-tenant aggregate instead of whichever tenant ran last.
  const backlogByTenant = new Map<string, DomainEventBacklogRow[]>();

  const { tenants, perTenant, failedTenants } = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const result = await dispatchDomainEventsForTenant(sql, tenantId, {
        limit: options.limit,
        now,
        correlationId: ctx.correlationId
      });

      backlogByTenant.set(
        tenantId,
        await collectDomainEventBacklogRows(sql, tenantId)
      );

      return result;
    },
    { signal: ctx.signal, maxPasses: options.maxPasses }
  );

  const backlogAggregate: DomainEventBacklogAggregate = new Map();

  for (const rows of backlogByTenant.values()) {
    foldDomainEventBacklogRows(backlogAggregate, rows);
  }

  flushDomainEventBacklogGauges(backlogAggregate);

  const tenantsHitPassLimit = [...perTenant.entries()]
    .filter(([, outcome]) => outcome.hitPassLimit)
    .map(([tenantId]) => tenantId);

  const aggregated = [...perTenant.values()]
    .flatMap((outcome) => outcome.passes)
    .reduce<DispatchDomainEventsResult>(
      (acc, pass) => ({
        consumersProcessed: acc.consumersProcessed + pass.consumersProcessed,
        claimed: acc.claimed + pass.claimed,
        delivered: acc.delivered + pass.delivered,
        retried: acc.retried + pass.retried,
        deadLettered: acc.deadLettered + pass.deadLettered,
        skipped: acc.skipped + pass.skipped
      }),
      {
        consumersProcessed: 0,
        claimed: 0,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
        skipped: 0
      }
    );

  return {
    tenantsChecked: tenants.length,
    tenantsHitPassLimit,
    failedTenants,
    ...aggregated
  };
}

// Composition root (ADR-0179 section 2, amended by slice 2b): a domain-event
// consumer may enqueue e-mail (hr_workforce's attendance-correction settler
// does), which hashes the recipient under EMAIL_RECIPIENT_HASH_KEYS, so this
// process installs the ring source itself.
installEmailRecipientRingFromEnv();

async function main() {
  // Preflight (audit M-2 of #1828): with email on and no usable ring the enqueue
  // answers "queued: 0", which this job's callers read as "handled" and consume
  // their pending work. Refuse BEFORE any statement; the work stays pending.
  const refusal = emailRecipientRingPreflightRefusal("domain-events:dispatch");

  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 1;

    return;
  }

  const sql = getWorkerDatabaseClient();

  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "domain-events:dispatch",
        description:
          "Claims/executes/finalizes due awcms_domain_event_deliveries rows for every active tenant and registered consumer.",
        handler: async (ctx) => {
          const dispatchResult = await runDomainEventsDispatch(sql, ctx);
          const hitPassLimit = dispatchResult.tenantsHitPassLimit.length > 0;
          const hasFailedTenants = dispatchResult.failedTenants.length > 0;

          console.log(
            `domain-events:dispatch complete — correlationId=${ctx.correlationId} ` +
              `tenants=${dispatchResult.tenantsChecked} claimed=${dispatchResult.claimed} ` +
              `delivered=${dispatchResult.delivered} retried=${dispatchResult.retried} ` +
              `deadLettered=${dispatchResult.deadLettered} skipped=${dispatchResult.skipped}` +
              (ctx.dryRun ? " (dry-run: nothing was dispatched)" : "") +
              (hitPassLimit
                ? ` (WARNING: ${dispatchResult.tenantsHitPassLimit.length} tenant(s) still had backlog remaining after the pass-count safety bound)`
                : "")
          );

          return {
            status: hasFailedTenants || hitPassLimit ? "partial" : "success",
            itemCounts: {
              tenantsChecked: dispatchResult.tenantsChecked,
              claimed: dispatchResult.claimed,
              delivered: dispatchResult.delivered,
              retried: dispatchResult.retried,
              deadLettered: dispatchResult.deadLettered,
              skipped: dispatchResult.skipped,
              failedTenants: dispatchResult.failedTenants.length
            },
            detail: hasFailedTenants
              ? `Tenant pass FAILED (error class logged, no message) for: ${dispatchResult.failedTenants.map((f) => f.tenantId).join(", ")}`
              : hitPassLimit
                ? `Backlog not fully drained for: ${dispatchResult.tenantsHitPassLimit.join(", ")}`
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
  await main();
}
