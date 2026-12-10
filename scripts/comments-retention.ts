/**
 * comments-retention.ts — `bun run comments:retention`.
 *
 * ADR-0041, ported from awcms-micro Issue #271. Internal worker entrypoint —
 * not exposed over HTTP, run on a schedule (cron/systemd timer/k8s CronJob).
 * Two bounded passes per active tenant:
 *
 *   1. `anonymizeAgedComments` — NULLs author identity fields on comments older
 *      than the retention cutoff, RETAINING the row, its body, and its
 *      append-only moderation history, and appending an `anonymize` moderation
 *      event. SKIPPED for a tenant whose comment-content descriptor is under an
 *      active legal hold (legal hold overrides retention, ADR-0037).
 *   2. `purgeUnconfirmedReplySubscriptions` — deletes double-opt-in reply
 *      subscriptions never confirmed within the confirmation window. They can
 *      never be used to notify anyone, so retaining a recipient reference serves
 *      no purpose.
 *
 *   3. Abuse reports (`awcms_comments_reports`, Issue #1933, sql/985): reports
 *      RESOLVED (`reviewed`/`dismissed`) more than 395 days ago are DELETED, and
 *      reports CREATED more than 90 days ago, in ANY status (an `open` report
 *      included), are ANONYMISED (reporter address hash replaced by
 *      `anonymized:<uuid>`, free text emptied). An `open` report is never
 *      deleted. Deletion runs first so a report old enough to go is not
 *      rewritten. SKIPPED for a tenant under an active legal hold on the
 *      `comments.reports` descriptor. The two windows are the owner's and are
 *      fixed (also enforced in the database for this role), not env settings.
 *      The first run after the migration anonymises every report created more
 *      than 90 days ago. A failure of a report pass for one tenant is logged,
 *      sets a non-zero exit code at the end, and stops neither the comment
 *      passes nor the other tenants.
 *
 * The abuse-event and long-stale confirmed-subscription purges are NOT here —
 * those are `generic` data_lifecycle descriptors handled by that engine
 * (`module.ts`). This job owns only what the generic engine cannot express.
 *
 * Each pass loops in bounded batches per tenant until it does nothing or
 * `MAX_PASSES_PER_TENANT` is hit, the same safety bound the other purge jobs use.
 *
 * This job does NOT go through `runJob` (`src/lib/jobs/job-runner.ts`), so it
 * has no advisory lock, no `JobResult` telemetry, and no cooperative
 * cancellation — schedule it from ONE cron entry. Migration is tracked in
 * issue #291; the header used to claim it mirrored `form-draft-purge.ts` and
 * `audit-log-purge.ts`, and a reader who believed that would assume
 * protections this script does not have.
 *
 * Retention is configurable in priority order: `--retention-days=<n>`, then
 * `COMMENTS_RETENTION_DAYS`, then `COMMENTS_DEFAULT_ANONYMIZE_DAYS` (365).
 *
 * ## `--dry-run`
 *
 * Counts what each pass would touch and changes nothing — no UPDATE, no DELETE,
 * and no `anonymize` moderation event. Anonymization is IRREVERSIBLE (the
 * identity columns are NULLed, not archived) and step 2 physically deletes
 * rows, so a preview is the difference between knowing the first run's blast
 * radius and discovering it. It shares `resolveCommentsRetentionCutoff` with
 * the real path and asks the SAME legal-hold guard, reporting held tenants
 * rather than counting rows no run would touch.
 *
 * Runs as the least-privilege `awcms_worker` role. RLS is FORCE'd for that role
 * too, so every pass is wrapped in `withTenant` — without it the queries would
 * see nothing rather than crossing tenants.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  COMMENTS_DEFAULT_ANONYMIZE_DAYS,
  anonymizeAgedComments,
  anonymizeResolvedReports,
  previewCommentsRetention,
  previewResolvedReports,
  purgeResolvedReports,
  purgeUnconfirmedReplySubscriptions
} from "../src/modules/comments/application/comment-retention";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";

const MAX_PASSES_PER_TENANT = 50;

type TenantRow = { id: string };

function resolveRetentionDays(): number {
  const flag = process.argv.find((arg) => arg.startsWith("--retention-days="));

  if (flag) {
    const parsed = Number(flag.split("=")[1]);

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  const envValue = process.env.COMMENTS_RETENTION_DAYS;

  if (envValue) {
    const parsed = Number(envValue);

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return COMMENTS_DEFAULT_ANONYMIZE_DAYS;
}

async function main() {
  const sql = getWorkerDatabaseClient();
  const correlationId = crypto.randomUUID();
  const retentionDays = resolveRetentionDays();
  const dryRun = process.argv.includes("--dry-run");

  try {
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active'
    `) as TenantRow[];

    if (dryRun) {
      const now = new Date();
      let wouldAnonymize = 0;
      let wouldPurge = 0;
      let heldTenants = 0;
      let wouldAnonymizeReports = 0;
      let wouldDeleteReports = 0;
      let anonymizeCutoffIso = "";

      for (const tenant of tenants) {
        const reportPreview = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            previewResolvedReports(tx, tenant.id, legalHoldGuardPortAdapter),
          { workClass: "maintenance" }
        );

        wouldAnonymizeReports += reportPreview.wouldAnonymize;
        wouldDeleteReports += reportPreview.wouldDelete;
        if (reportPreview.skippedForLegalHold) heldTenants += 1;

        const preview = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            previewCommentsRetention(tx, tenant.id, legalHoldGuardPortAdapter, {
              retentionDays,
              now
            }),
          { workClass: "maintenance" }
        );

        wouldAnonymize += preview.wouldAnonymize;
        wouldPurge += preview.wouldPurgeSubscriptions;
        if (preview.skippedForLegalHold) heldTenants += 1;
        anonymizeCutoffIso = preview.anonymizeCutoff.toISOString();
      }

      console.log(
        `comments:retention DRY RUN — correlationId=${correlationId} ` +
          `retentionDays=${retentionDays} cutoff=${anonymizeCutoffIso} ` +
          `tenants=${tenants.length} wouldAnonymize=${wouldAnonymize} ` +
          `wouldPurgeSubscriptions=${wouldPurge} ` +
          `wouldAnonymizeReports=${wouldAnonymizeReports} ` +
          `wouldDeleteReports=${wouldDeleteReports} heldTenants=${heldTenants} ` +
          `(nothing was changed)`
      );
      return;
    }

    let totalAnonymized = 0;
    let totalPurged = 0;
    let totalReportsDeleted = 0;
    let totalReportsAnonymized = 0;
    let reportHeldTenants = 0;
    const reportPassFailures: string[] = [];
    let heldTenants = 0;
    const now = new Date();
    let cutoffIso = "";

    for (const tenant of tenants) {
      // Reports: delete first (so a report old enough to go is not rewritten),
      // then anonymise the rest. A legal hold skips both.
      for (const [pass, total] of [
        [purgeResolvedReports, "deleted"],
        [anonymizeResolvedReports, "anonymized"]
      ] as const) {
        try {
          for (let i = 0; i < MAX_PASSES_PER_TENANT; i += 1) {
            const result = await withTenantOrThrow(
              sql,
              tenant.id,
              (tx) => pass(tx, tenant.id, legalHoldGuardPortAdapter),
              { workClass: "maintenance" }
            );

            if (result.skippedForLegalHold) {
              if (total === "deleted" && i === 0) reportHeldTenants += 1;
              break;
            }

            if (total === "deleted") totalReportsDeleted += result.count;
            else totalReportsAnonymized += result.count;

            if (result.count === 0) break;
          }
        } catch (error) {
          // One tenant's failing report pass must not stop the comment passes
          // below or the other tenants: record it (named by tenant and pass),
          // keep going, and end with a non-zero exit code.
          reportPassFailures.push(`${tenant.id}:${total}`);
          logScriptFailure(
            `comments:retention report pass (${total}) FAILED for tenant ${tenant.id}`,
            error
          );
        }
      }

      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        const result = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            anonymizeAgedComments(tx, tenant.id, legalHoldGuardPortAdapter, {
              retentionDays,
              now
            }),
          { workClass: "maintenance" }
        );

        cutoffIso = result.cutoff.toISOString();

        if (result.skippedForLegalHold) {
          if (pass === 0) heldTenants += 1;
          break;
        }

        totalAnonymized += result.anonymizedCount;

        if (result.anonymizedCount === 0) {
          break;
        }
      }

      for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
        const result = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) => purgeUnconfirmedReplySubscriptions(tx, tenant.id, { now }),
          { workClass: "maintenance" }
        );

        totalPurged += result.purgedCount;

        if (result.purgedCount === 0) {
          break;
        }
      }
    }

    console.log(
      `comments:retention complete — correlationId=${correlationId} ` +
        `retentionDays=${retentionDays} cutoff=${cutoffIso} ` +
        `tenants=${tenants.length} anonymized=${totalAnonymized} ` +
        `unconfirmedSubscriptionsPurged=${totalPurged} ` +
        `reportsDeleted=${totalReportsDeleted} ` +
        `reportsAnonymized=${totalReportsAnonymized} ` +
        `legalHoldSkipped=${heldTenants} reportLegalHoldSkipped=${reportHeldTenants} ` +
        `reportPassFailures=${reportPassFailures.length}`
    );
  } catch (error) {
    logScriptFailure("comments:retention FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
