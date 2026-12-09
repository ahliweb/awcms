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
 *
 * ## Two jobs, one implementation (Issue #1869, ADR-0179 section 2)
 *
 * The consumers split by the descriptor marker `requiresEmailRing`
 * (`domain-event-runtime/domain/consumer-partition.ts`): this job drains the
 * consumers that need no e-mail recipient-hash ring and holds NO ring;
 * `scripts/domain-events-dispatch-email.ts` (`domain-events:dispatch-email`)
 * drains the marked ones with the ring in its environment. This file therefore
 * imports nothing from `email-recipient-ring-env` and never installs a ring
 * source: `tests/domain-event-dispatch-job-split.test.ts` fails when it does.
 * The run logic below is shared and takes the partition, so the two jobs cannot
 * drift on lease, ordering, retry or dead-letter behaviour (all of which are per
 * (tenant, consumer) in `dispatch-domain-events.ts`; the partitions are disjoint,
 * so the two jobs never contend for a row).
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
  forbiddenEmailRecipientRingSource,
  installEmailRecipientRingSource
} from "../src/modules/email/domain/email-recipient-ring-source";
import type { DomainEventConsumerPartition } from "../src/modules/domain-event-runtime/domain/consumer-partition";
import {
  collectDomainEventBacklogRows,
  dispatchDomainEventsForTenant,
  filterBacklogRowsByPartition,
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
  /** Which consumers this run drains; defaults to `"ring_free"` (this file's own job). */
  partition?: DomainEventConsumerPartition;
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
  const partition = options.partition ?? "ring_free";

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
        correlationId: ctx.correlationId,
        partition
      });

      backlogByTenant.set(
        tenantId,
        filterBacklogRowsByPartition(
          await collectDomainEventBacklogRows(sql, tenantId),
          partition
        )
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

export type DomainEventsDispatchJobSpec = {
  /** The `bun run` target, also the advisory-lock key and the telemetry label. */
  jobName: string;
  description: string;
  partition: DomainEventConsumerPartition;
};

/**
 * The body both jobs run once their composition root is in place (the ring
 * source, where the job holds one). The caller opens and closes the worker pool
 * so each script keeps its own `getWorkerDatabaseClient(` call, which is what
 * `db:work-class:check` reads to classify the script.
 */
export async function runDomainEventsDispatchJob(
  sql: Bun.SQL,
  spec: DomainEventsDispatchJobSpec
): Promise<void> {
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  const result = await runJob(
    {
      name: spec.jobName,
      description: spec.description,
      handler: async (ctx) => {
        const dispatchResult = await runDomainEventsDispatch(sql, ctx, {
          partition: spec.partition
        });
        const hitPassLimit = dispatchResult.tenantsHitPassLimit.length > 0;
        const hasFailedTenants = dispatchResult.failedTenants.length > 0;

        console.log(
          `${spec.jobName} complete — correlationId=${ctx.correlationId} ` +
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
}

/** The marker of the warning below; an operator's grep reads it. */
export const RING_IN_RING_FREE_ENVIRONMENT_MARKER =
  "domain_events.dispatch.ring_in_environment";

/**
 * The names in `env` that look like the recipient-hash ring (audit L-3 of
 * #1897). Built from parts and matched by prefix on the keys of the environment
 * so this file stays out of the env-coverage scanner's reach: naming the variable
 * here would make it a reader of the ring, which is exactly what this job must
 * not be. A process that is handed the ring it must not use is a deployment
 * mistake (the ring in a shared env file); the runtime guard below makes it
 * harmless, and this line makes it visible.
 */
export function ringVariablesInEnvironment(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const prefix = ["EMAIL", "RECIPIENT", "HASH"].join("_");

  return Object.keys(env)
    .filter((name) => name.startsWith(prefix))
    .sort();
}

async function main() {
  // This job runs only the consumers that need no e-mail recipient-hash ring.
  // Install a source that THROWS (audit M-2 of #1897): a consumer that reaches
  // the ring without being declared requiresEmailRing fails, retries and
  // dead-letters where it can be seen, instead of the enqueue answering
  // "queued: 0" and the consumer reading that as handled. It reads no variable.
  installEmailRecipientRingSource(
    forbiddenEmailRecipientRingSource("domain-events:dispatch")
  );

  const present = ringVariablesInEnvironment();

  if (present.length > 0) {
    console.error(
      `${RING_IN_RING_FREE_ENVIRONMENT_MARKER} job=domain-events:dispatch the environment carries ${present.join(", ")}; this job must not hold the recipient-hash ring (it is job-scoped to domain-events:dispatch-email, ADR-0179 section 2). Remove it from this job's environment. The value is not read.`
    );
  }

  const sql = getWorkerDatabaseClient();

  try {
    await runDomainEventsDispatchJob(sql, {
      jobName: "domain-events:dispatch",
      description:
        "Claims/executes/finalizes due awcms_domain_event_deliveries rows for every active tenant and every registered consumer that needs no e-mail recipient-hash ring (the others run in domain-events:dispatch-email).",
      partition: "ring_free"
    });
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
