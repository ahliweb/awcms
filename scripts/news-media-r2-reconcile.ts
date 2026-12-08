/**
 * news-media-r2-reconcile.ts — `bun run news-media:reconcile`.
 *
 * Issue #690 (epic #679, platform-hardening — "runtime/worker hardening"
 * wave, following #691/#689/#694/#695/#687/#697). Pending/orphan R2 media
 * lifecycle cleanup and DB-vs-R2 reconciliation for the news-portal
 * full-online R2-only media registry (`awcms_news_media_objects`,
 * `sql/041_awcms_news_media_object_registry_schema.sql`). Ported from
 * awcms-mini (`scripts/news-media-r2-reconcile.ts`).
 *
 * Built on the shared worker runner (`src/lib/jobs/job-runner.ts`, Issue
 * #697) from day one — this is a NEW job, not a migration of an existing
 * script, so there is no "before" behavior to preserve; every concern
 * (advisory lock, timeout, correlation id, exit code, JSON telemetry) comes
 * straight from `runJob`, same as `logs:audit:purge`/`modules:sync` (the two
 * jobs #697 already migrated).
 *
 * ## Two steps, and only one of them is gated on R2
 *
 * 1. **Registry purge (Issue #1819).** A pure database step: soft-deleted,
 *    unreferenced `awcms_news_media_objects` rows past 180 days are hard-deleted
 *    (`media-registry-purge.ts`). It needs no R2 and runs on every deployment
 *    that runs the job, so a deployment that switched R2 off still honours the
 *    owner's retention decision. It runs FIRST: the bytes of a row it removes
 *    are then an orphan-in-R2 when step 2 lists the bucket.
 * 2. **R2 reconciliation (Issue #690).** `NEWS_MEDIA_R2_ENABLED`
 *    (`news-media-r2-config.ts`) is the SAME master switch the upload/finalize
 *    endpoints already gate on. When it is not `"true"`, this step is skipped
 *    (before touching R2) — safe to schedule unconditionally on every
 *    deployment profile, including offline/LAN ones where R2-only news media is
 *    never enabled at all.
 *
 * ## Two buckets (ADR-0186 section 8, slice S3)
 *
 * A PRIVATE object lives in a separate bucket with its own key pair. Step 2 runs
 * one pass per bucket, each with its OWN client: public rows against the public
 * bucket with the public pair, private rows against the private bucket with the
 * private pair (`resolvePrivateMediaJobStorage`). When the private bucket is not
 * configured (or is the public one, or shares its key pair) the job SKIPS private
 * rows and prints how many; it never lists or deletes through the public client
 * on their behalf. This job is the ONLY one granted the private key pair
 * (`JOB_SCOPED`), and the registry purge of step 1 needs neither bucket: it
 * removes rows and tombstones the keys, bucket-agnostic.
 *
 * ## No local filesystem fallback, no binary payload in Postgres
 *
 * This job only ever talks to Cloudflare R2 (via `NewsMediaR2Client`, Bun's
 * native `Bun.S3Client`) and to `awcms_news_media_objects` metadata —
 * it never reads/writes a local file, and never stores object bytes
 * anywhere (this table has no binary column and never will,
 * `sql/041_awcms_news_media_object_registry_schema.sql`'s own header).
 *
 * ## Never logs signed URLs, credentials, or object bytes
 *
 * Every log line/telemetry field below is a bare `object_key` (e.g.
 * `news-media/{tenantId}/2026/07/uuid.jpg` — no PII, no credential, per
 * `news-media-object-key.ts`'s own design), a count, or a provider error
 * message already truncated/sanitized by `news-media-r2-client.ts`. Nothing
 * here ever constructs or logs a presigned URL.
 *
 * ## `--dry-run`
 *
 * Categorizes every active tenant's media rows against the real R2 bucket
 * listing WITHOUT deleting or modifying anything — safe to run in
 * production to preview impact. See `news-media-reconciliation.ts`'s own
 * header for the exact categories (`healthy`/`orphanInDb`/`expiredPending`/
 * `orphanInR2`) and the ordering/race-safety guarantees the
 * REAL (non-dry-run) path applies.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry,
  type JobHandlerResult
} from "../src/lib/jobs/job-runner";
import { createNewsMediaR2Client } from "../src/modules/media-library/infrastructure/media-r2-client";
import { resolveNewsMediaR2Config } from "../src/modules/media-library/domain/media-r2-config";
import { resolvePrivateMediaJobStorage } from "../src/modules/media-library/domain/private-media-job-storage";
import { reconcileNewsMediaForAllTenants } from "../src/modules/media-library/application/media-reconciliation";
import { purgeMediaRegistryForAllTenants } from "../src/modules/media-library/application/media-registry-purge";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";

async function main() {
  const config = resolveNewsMediaR2Config();
  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  // `awcms_worker` least-privilege role — see
  // `sql/041_awcms_news_media_object_registry_schema.sql`'s
  // `GRANT SELECT, UPDATE, DELETE ON awcms_news_media_objects TO awcms_worker`,
  // narrowed by `sql/870` (UPDATE on two columns, a status guard, a DELETE floor).
  const sql = getWorkerDatabaseClient();
  // The R2 client exists only when the R2 reconciliation will run. The registry
  // purge below is a pure database step and must not depend on it.
  const r2Client = config.enabled
    ? createNewsMediaR2Client({
        accountId: config.accountId,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        bucket: config.bucket
      })
    : null;

  // ADR-0186: the private bucket's client, only when the block is fully and
  // separately configured. A reason is printed otherwise, so "no private pass"
  // is never silent.
  const privateStorage = config.enabled
    ? resolvePrivateMediaJobStorage()
    : null;
  const privateClient =
    privateStorage && privateStorage.ready
      ? {
          bucket: privateStorage.config.bucket,
          client: createNewsMediaR2Client({
            accountId: privateStorage.config.accountId,
            accessKeyId: privateStorage.config.accessKeyId,
            secretAccessKey: privateStorage.config.secretAccessKey,
            bucket: privateStorage.config.bucket
          })
        }
      : null;

  if (privateStorage && !privateStorage.ready) {
    console.log(
      `news-media:reconcile — private media is not reachable from this job (${privateStorage.reason}); private rows are skipped, never reconciled through the public bucket.`
    );
  }

  if (!config.enabled) {
    console.log(
      'news-media:reconcile — R2 reconciliation skipped: NEWS_MEDIA_R2_ENABLED is not "true" (no R2-only news media in use). The registry purge step still runs.'
    );
  }

  try {
    const result = await runJob(
      {
        name: "news-media:reconcile",
        description:
          "Purges soft-deleted, unreferenced awcms_news_media_objects rows past 180 days, then reconciles the metadata against the real R2 bucket contents; cleans up expired pending uploads and grace-period-expired orphans in bounded batches.",
        // R2 network calls (list/delete, each individually timeout-bound at
        // 10s default) across every active tenant can run long on a large
        // bucket — generous but still bounded, same reasoning
        // `email:dispatch`'s own timeout override uses.
        timeoutMs: 30 * 60 * 1000,
        handler: async (ctx): Promise<JobHandlerResult> => {
          // Step 1 (Issue #1819): the registry rows. Database only, bounded per
          // tenant, run BEFORE the R2 reconciliation so the bytes of a row
          // purged now are already an orphan-in-R2 when the listing below runs.
          // A tenant whose purge throws is named and the rest carry on.
          const purge = await purgeMediaRegistryForAllTenants(
            sql,
            legalHoldGuardPortAdapter,
            {
              dryRun: ctx.dryRun,
              signal: ctx.signal,
              correlationId: ctx.correlationId
            }
          );

          console.log(
            `news-media:reconcile registry purge — correlationId=${ctx.correlationId} ` +
              `tenants=${purge.tenantsChecked} ${ctx.dryRun ? "wouldPurge" : "purged"}=${purge.purged} ` +
              `tombstonesSwept=${purge.tombstonesSwept} held=${purge.tenantsHeld} hitPassLimit=${purge.tenantsHitPassLimit.length} ` +
              `failedTenants=${purge.failedTenants.length}` +
              (purge.failedTenants.length > 0
                ? ` (${purge.failedTenants.map((f) => `${f.tenantId}:${f.errorClass}`).join(", ")})`
                : "")
          );

          // A dry run counts under its own key, so a telemetry consumer never
          // reads "rows purged" off a run that deleted nothing (audit LOW-5).
          const purgeCounts: Record<string, number> = ctx.dryRun
            ? {
                registryWouldPurge: purge.purged,
                registryTenantsFailed: purge.failedTenants.length
              }
            : {
                registryPurged: purge.purged,
                registryTombstonesSwept: purge.tombstonesSwept,
                registryTenantsFailed: purge.failedTenants.length
              };

          const purgePartial =
            purge.aborted ||
            purge.failedTenants.length > 0 ||
            purge.tenantsHitPassLimit.length > 0;

          if (!r2Client) {
            return {
              status: purgePartial ? "partial" : "success",
              itemCounts: purgeCounts,
              detail: purgePartial
                ? "The registry purge did not finish for every tenant (a failing tenant, a backlog past the pass bound, or an abort) — retried next run."
                : undefined
            };
          }

          const summary = await reconcileNewsMediaForAllTenants(
            sql,
            config,
            r2Client,
            {
              dryRun: ctx.dryRun,
              signal: ctx.signal,
              privateStorage: privateClient
            }
          );

          const { totals } = summary;
          const hadFailures =
            totals.tenantsWithR2ListFailure > 0 ||
            totals.expiredPendingDeferred > 0 ||
            totals.orphanInR2Deferred > 0;

          console.log(
            `news-media:reconcile complete — correlationId=${ctx.correlationId} ` +
              `tenants=${totals.tenantsChecked} healthy=${totals.healthy} ` +
              `privateRowsSkipped=${totals.privateRowsSkipped} ` +
              `orphanInDb=${totals.orphanInDb} ` +
              `expiredPending(total=${totals.expiredPendingTotal},deleted=${totals.expiredPendingDeleted},racedSkipped=${totals.expiredPendingRacedSkipped},deferred=${totals.expiredPendingDeferred}) ` +
              `orphanInR2(total=${totals.orphanInR2Total},eligible=${totals.orphanInR2Eligible},deleted=${totals.orphanInR2Deleted},raceAverted=${totals.orphanInR2RaceAverted},heldByPurgeGrace=${totals.orphanInR2HeldByPurgeGrace},deferred=${totals.orphanInR2Deferred})` +
              (ctx.dryRun ? " (dry-run: nothing was deleted/modified)" : "") +
              (totals.tenantsWithR2ListFailure > 0
                ? ` (WARNING: ${totals.tenantsWithR2ListFailure} tenant(s) had an R2 listing failure this run — skipped, retried next run)`
                : "")
          );

          if (totals.orphanInDb > 0) {
            console.log(
              `news-media:reconcile — ${totals.orphanInDb} object(s) reported as orphan-in-DB (DB row expects an R2 object that is missing) — REPORT ONLY, no automatic remediation; follow the news_portal R2 backup lifecycle operator SOP.`
            );
          }

          return {
            status:
              summary.aborted || hadFailures || purgePartial
                ? "partial"
                : "success",
            itemCounts: {
              ...purgeCounts,
              tenantsChecked: totals.tenantsChecked,
              healthy: totals.healthy,
              orphanInDb: totals.orphanInDb,
              privateRowsSkipped: totals.privateRowsSkipped,
              expiredPendingDeleted: totals.expiredPendingDeleted,
              orphanInR2Deleted: totals.orphanInR2Deleted
            },
            detail: summary.aborted
              ? "Aborted before every active tenant was processed (timeout/termination) — remaining tenants retried next run."
              : hadFailures
                ? "One or more R2 operations were deferred/failed this run (provider outage or listing failure) — retried next run."
                : purgePartial
                  ? "The registry purge did not finish for every tenant (a failing tenant, a backlog past the pass bound, or an abort) — retried next run."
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
