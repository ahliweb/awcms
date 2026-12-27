/**
 * edge-cache-purge.ts — `bun run edge-cache:purge`.
 *
 * ADR-0042. Drains the durable invalidation queue (`sql/068`) and sends one
 * Varnish `BAN` per surrogate key. Internal worker entrypoint, never exposed
 * over HTTP; run on a short schedule (every 10–30s) so an editor's publish shows
 * up at the edge promptly.
 *
 * Runs as the least-privilege `awcms_worker` role. RLS is FORCE'd for that role
 * too, so every statement is wrapped in `withTenant` — without it the queries
 * would see nothing rather than crossing tenants.
 *
 * ## Exit behaviour
 *
 * A key that Varnish REJECTS (400) parks its row and the pass continues: one bad
 * row must not strand the rest of the batch. The job only reports failure for a
 * fault that prevents it running at all, for a credential that Varnish or the CDN
 * refuses and for an endpoint that answers as Varnish would not. That means a
 * green exit does NOT imply every invalidation landed — the `failed` count in the
 * summary line is what says that.
 *
 * ## An outage spends one attempt per run (Issue #2236)
 *
 * A 5xx, a timeout or a refused connection says something about Varnish, not
 * about the row, and it holds for the next row as well. So the first one stops
 * the sends for the rest of the run, for every tenant (`varnishHalt`). The row
 * that was sent goes back to `pending` with its attempt counted; the claimed
 * rows behind it are released without one. The attempt is counted so that an
 * endpoint that never recovers still parks rows in `failed`, one at a time,
 * where an operator sees them.
 *
 * Without the stop, the next pass of the same run claimed the row again, and an
 * outage of a few seconds parked every waiting row: five attempts, one run.
 *
 * ## A refused token spends none (Issue #2248)
 *
 * Varnish answers 403 when its `EDGE_CACHE_PURGE_TOKEN` differs from ours, for
 * instance halfway through a rotation, and when we call from an address outside
 * `purge_clients`. That is configuration, not a verdict on any row. The run stops
 * as it does for an outage, but every claimed row goes back uncounted, the one
 * that was sent included, and the job exits 1. The queue waits until the
 * configuration is repaired; nothing sends a `failed` row again.
 *
 * ## So does an unexpected answer (Issue #2270)
 *
 * The bundled VCL answers a purge with 200, 400, 403 or 500. A 404, or another
 * status outside that list and below 500, means the request reached something
 * else: a wrong `EDGE_CACHE_PURGE_ENDPOINT`, or a VCL without the purge path.
 * It is treated as a refused token is: every claimed row goes back uncounted and
 * the job exits 1. Before, one run parked the whole queue in `failed`.
 *
 * ## Retention (ADR-0076)
 *
 * `done` rows are pruned after seven days, `failed` rows after 180 — two
 * windows because they answer to two different readers, and both declared in
 * `data-lifecycle/domain/infrastructure-lifecycle-registry.ts` rather than
 * here, so the numbers this job enforces are the ones the lifecycle registry
 * publishes. A tenant under an active legal hold over `edge_cache.purges` is
 * skipped for retention while its sends continue.
 *
 * ## CDN purge (Issue #1282, revisit of C14) — off by default
 *
 * With `EDGE_CACHE_CDN_PURGE=on` a row is done only after the Varnish BAN AND a
 * CDN purge-by-tag succeed. Tags are deduplicated and sent 100 per request. A
 * rate limit or a rejected credential stops the CDN calls for the rest of the
 * run and RELEASES the rows without spending an attempt (nothing is dropped, and
 * nothing walks toward the dead-letter for a fault that is not the row's). With
 * the flag on and credentials missing, the job refuses to start a pass at all
 * (exit code 1) so the queue keeps every row. See
 * `src/lib/edge-cache/cdn-client.ts`.
 *
 * ## No-op when disabled
 *
 * With `EDGE_CACHE_MODE` off or no purge endpoint configured, the job exits
 * immediately without touching the database, so it is safe to schedule
 * unconditionally across deployments that have not adopted the edge cache.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { purgeCdnForRows } from "../src/lib/edge-cache/cdn-client";
import {
  listMissingCdnPurgeSettings,
  loadCdnPurgeConfig
} from "../src/lib/edge-cache/cdn-purge-config";
import { loadEdgeCacheConfig } from "../src/lib/edge-cache/config";
import { recordGauge } from "../src/lib/observability/metrics-port";
import {
  claimEdgeCachePurges,
  markEdgeCachePurgeDone,
  markEdgeCachePurgeFailed,
  pruneTerminalEdgeCachePurges,
  releaseEdgeCachePurge
} from "../src/lib/edge-cache/purge-queue";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { sendEdgeCachePurge } from "../src/lib/edge-cache/varnish-client";

/** Safety bound mirroring the other purge jobs — never loop unboundedly. */
const MAX_PASSES_PER_TENANT = 50;

type TenantRow = { id: string };

/** A fault only an operator can repair: no row loses an attempt, exit code 1. */
function isConfigurationFault(kind: string | null): boolean {
  return kind === "auth" || kind === "unexpected";
}

async function main(): Promise<void> {
  const correlationId = crypto.randomUUID();
  const config = loadEdgeCacheConfig();

  if (config.mode === "off" || !config.purgeEndpoint) {
    console.log(
      `edge-cache:purge skipped — correlationId=${correlationId} ` +
        `mode=${config.mode} endpointConfigured=${Boolean(config.purgeEndpoint)}`
    );

    return;
  }

  const cdn = loadCdnPurgeConfig();
  const missingCdn = listMissingCdnPurgeSettings(cdn);

  if (missingCdn.length > 0) {
    // Fail closed: do not ban in Varnish and leave the CDN behind. The queue
    // keeps every row; fix the settings and the next run drains it.
    console.error(
      `edge-cache:purge REFUSED — correlationId=${correlationId} ` +
        `EDGE_CACHE_CDN_PURGE=on but unusable settings: ${missingCdn.join(", ")}`
    );
    process.exitCode = 1;

    return;
  }

  const sql = getWorkerDatabaseClient();
  const now = new Date();
  let cdnPurged = 0;
  let cdnFailed = 0;
  let cdnReleased = 0;
  let cdnMaxLagSeconds = 0;
  let cdnHalt: "rate_limited" | "auth" | "unavailable" | null = null;

  let sent = 0;
  let failed = 0;
  let varnishReleased = 0;
  let varnishHalt: "auth" | "unavailable" | "unexpected" | null = null;
  let prunedCompleted = 0;
  let prunedFailed = 0;
  let heldTenants = 0;

  try {
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active'
    `) as TenantRow[];

    for (const tenant of tenants) {
      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        if (varnishHalt !== null || cdnHalt !== null) {
          break;
        }

        const claimed = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            claimEdgeCachePurges(
              tx,
              tenant.id,
              config.purgeBatchSize,
              new Date()
            ),
          { workClass: "background_sync" }
        );

        if (claimed.length === 0) {
          break;
        }

        const varnishOk: typeof claimed = [];

        for (const [index, row] of claimed.entries()) {
          const outcome = await sendEdgeCachePurge(row.surrogate_key, {
            config
          });

          if (outcome.ok && cdn.enabled) {
            // Not done yet: the CDN step below decides.
            varnishOk.push(row);
            continue;
          }

          // The rows behind a stop were never sent, so they keep their attempt.
          const untried =
            outcome.ok || outcome.kind === "rejected"
              ? []
              : claimed.slice(index + 1);

          // Each outcome is committed on its own so a crash mid-batch loses at
          // most one row's status, not the whole pass's progress.
          await withTenantOrThrow(
            sql,
            tenant.id,
            async (tx) => {
              const stamp = new Date();

              if (outcome.ok) {
                await markEdgeCachePurgeDone(tx, row.id, stamp);

                return;
              }

              if (isConfigurationFault(outcome.kind)) {
                await releaseEdgeCachePurge(tx, row.id, outcome.detail, stamp);
              } else {
                await markEdgeCachePurgeFailed(
                  tx,
                  row.id,
                  outcome.detail,
                  stamp,
                  outcome.kind === "rejected"
                );
              }

              for (const item of untried) {
                await releaseEdgeCachePurge(
                  tx,
                  item.id,
                  `Varnish purge paused (${outcome.kind}); will retry.`,
                  stamp
                );
              }
            },
            { workClass: "background_sync" }
          );

          if (outcome.ok) {
            sent += 1;
            continue;
          }

          if (isConfigurationFault(outcome.kind)) varnishReleased += 1;
          else failed += 1;

          if (outcome.kind !== "rejected") {
            varnishReleased += untried.length;
            varnishHalt = outcome.kind;
            break;
          }
        }

        if (cdn.enabled && varnishOk.length > 0) {
          const decisions = await purgeCdnForRows(varnishOk, { config: cdn });
          const createdAt = new Map(
            varnishOk.map((row) => [row.id, new Date(row.created_at)])
          );

          if (decisions.halt !== null) cdnHalt = decisions.halt;

          await withTenantOrThrow(
            sql,
            tenant.id,
            async (tx) => {
              const stamp = new Date();

              for (const id of decisions.done) {
                await markEdgeCachePurgeDone(tx, id, stamp);
                const created = createdAt.get(id);

                if (created) {
                  cdnMaxLagSeconds = Math.max(
                    cdnMaxLagSeconds,
                    Math.round((stamp.getTime() - created.getTime()) / 1_000)
                  );
                }
              }
              for (const item of decisions.retry) {
                await markEdgeCachePurgeFailed(tx, item.id, item.detail, stamp);
              }
              for (const item of decisions.deadLetter) {
                await markEdgeCachePurgeFailed(
                  tx,
                  item.id,
                  item.detail,
                  stamp,
                  true
                );
              }
              for (const item of decisions.release) {
                await releaseEdgeCachePurge(tx, item.id, item.detail, stamp);
              }
            },
            { workClass: "background_sync" }
          );

          cdnPurged += decisions.done.length;
          sent += decisions.done.length;
          cdnFailed += decisions.retry.length + decisions.deadLetter.length;
          failed += decisions.retry.length + decisions.deadLetter.length;
          cdnReleased += decisions.release.length;
        }
      }

      const retention = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) =>
          pruneTerminalEdgeCachePurges(
            tx,
            tenant.id,
            legalHoldGuardPortAdapter,
            { now, limit: config.purgeBatchSize }
          ),
        { workClass: "background_sync" }
      );

      prunedCompleted += retention.prunedCompleted;
      prunedFailed += retention.prunedFailed;
      if (retention.heldByLegalHold) heldTenants += 1;
    }

    console.log(
      `edge-cache:purge complete — correlationId=${correlationId} ` +
        `mode=${config.mode} tenants=${tenants.length} ` +
        `sent=${sent} failed=${failed} ` +
        `varnishReleased=${varnishReleased} ` +
        `varnishHalt=${varnishHalt ?? "none"} ` +
        `prunedCompleted=${prunedCompleted} ` +
        `prunedFailed=${prunedFailed} legalHoldTenants=${heldTenants} ` +
        `cdn=${cdn.enabled ? "on" : "off"} cdnPurged=${cdnPurged} ` +
        `cdnFailed=${cdnFailed} cdnReleased=${cdnReleased} ` +
        `cdnMaxLagSeconds=${cdnMaxLagSeconds} cdnHalt=${cdnHalt ?? "none"}`
    );

    if (cdn.enabled) {
      for (const [itemName, value] of Object.entries({
        cdnPurged,
        cdnFailed,
        cdnReleased,
        cdnMaxLagSeconds
      })) {
        recordGauge("job_run_item_count", value, {
          jobName: "edge-cache:purge",
          itemName
        });
      }
    }

    if (isConfigurationFault(varnishHalt) || cdnHalt === "auth") {
      process.exitCode = 1;
    }
  } catch (error) {
    logScriptFailure("edge-cache:purge FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
