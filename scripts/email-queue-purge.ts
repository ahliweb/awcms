/**
 * email-queue-purge.ts — `bun run email:queue:purge`.
 *
 * Issue #468, ADR-0072. Internal worker entrypoint — not exposed over HTTP, run
 * on a schedule. Drives `src/modules/email/application/email-queue-purge.ts`
 * per tenant in bounded batches until a pass deletes nothing or
 * `MAX_PASSES_PER_TENANT` is hit, the same safety bound `form-draft-purge.ts`
 * and `push:queue:purge` use.
 *
 * Like those jobs, this one does NOT go through `runJob`
 * (`src/lib/jobs/job-runner.ts`), so it has no advisory lock, no `JobResult`
 * telemetry, and no cooperative cancellation — schedule it from ONE cron entry.
 * Said plainly rather than by mirroring a header that would imply protections
 * this script does not have.
 *
 * Runs regardless of `EMAIL_ENABLED`, unlike `email:dispatch`. A deployment
 * that turned email OFF still holds rows from when it was on, and those are
 * precisely the rows nothing else will ever clean up.
 *
 * ## `--dry-run`
 *
 * There is one, and the difference from `push:queue:purge` — which deliberately
 * has none — is the reason it exists rather than an inconsistency. That job's
 * tables were created by the same PR that created it, so its first run has at
 * most one retention window behind it. These two tables have been accumulating
 * since `sql/014` with no retention at all, so the FIRST run on a live
 * deployment is the largest delete this job will ever do, against rows nobody
 * has ever counted. Seeing that number before it happens is worth one flag.
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { fetchRetentionTenants } from "../src/lib/jobs/batching";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { log } from "../src/lib/logging/logger";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  EMAIL_ATTEMPT_DEFAULT_RETENTION_DAYS,
  EMAIL_MESSAGE_DEFAULT_RETENTION_DAYS,
  EMAIL_PROVIDER_EVENT_DEFAULT_RETENTION_DAYS,
  EMAIL_PROVIDER_EVENT_PENDING_RETENTION_DAYS,
  EMAIL_TEST_RECIPIENT_DEFAULT_RETENTION_DAYS,
  purgeEmailQueue,
  resolveEmailRetentionCutoff
} from "../src/modules/email/application/email-queue-purge";

const MAX_PASSES_PER_TENANT = 50;

type CountRow = { total: number };

/**
 * Counts what a real run WOULD delete, with the same predicates.
 *
 * Deliberately re-states the terminal statuses rather than importing a shared
 * fragment: a preview that could disagree with the delete is worse than no
 * preview, and the only way to make the two provably identical is a shared SQL
 * builder, which this repo does not have. `tests/email-queue-purge.test.ts`
 * pins the two lists against each other instead.
 */
export async function previewTenant(
  sql: Bun.SQL,
  tenantId: string,
  now: Date
): Promise<{
  attempts: number;
  messages: number;
  providerEvents: number;
  testRecipients: number;
}> {
  const messageCutoff = resolveEmailRetentionCutoff(
    now,
    EMAIL_MESSAGE_DEFAULT_RETENTION_DAYS
  );
  const attemptCutoff = resolveEmailRetentionCutoff(
    now,
    EMAIL_ATTEMPT_DEFAULT_RETENTION_DAYS
  );

  const attempts = (await sql`
    SELECT count(*)::int AS total
    FROM awcms_email_delivery_attempts a
    WHERE a.tenant_id = ${tenantId} AND a.attempted_at < ${attemptCutoff}
      -- Issue #2463: the same two conditions as the purge.
      AND NOT EXISTS (
        SELECT 1 FROM awcms_email_messages m
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = m.tenant_id
        JOIN awcms_identities i
          ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
        WHERE m.tenant_id = a.tenant_id AND m.id = a.message_id
          AND pr.status IN ('requested', 'applied')
          AND m.to_address <> '[erased]'
          AND lower(btrim(i.login_identifier)) = lower(btrim(m.to_address))
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_email_messages m
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = m.tenant_id
        JOIN awcms_profile_identifiers pi
          ON pi.tenant_id = pr.tenant_id AND pi.profile_id = pr.profile_id
        WHERE m.tenant_id = a.tenant_id AND m.id = a.message_id
          AND pr.status IN ('requested', 'applied')
          AND m.to_address <> '[erased]'
          AND pi.identifier_type = 'email'
          AND pi.normalized_value = lower(btrim(m.to_address))
      )
  `) as CountRow[];

  const messages = (await sql`
    SELECT count(*)::int AS total
    FROM awcms_email_messages m
    WHERE m.tenant_id = ${tenantId}
      AND m.status IN ('sent', 'failed', 'cancelled', 'suppressed')
      AND m.updated_at < ${messageCutoff}
      AND NOT EXISTS (
        SELECT 1 FROM awcms_processing_restrictions pr
        JOIN awcms_identities i
          ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
        WHERE pr.tenant_id = ${tenantId}
          AND pr.status IN ('requested', 'applied')
          AND m.to_address <> '[erased]'
          AND lower(btrim(i.login_identifier)) = lower(btrim(m.to_address))
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_processing_restrictions pr
        JOIN awcms_profile_identifiers pi
          ON pi.tenant_id = pr.tenant_id AND pi.profile_id = pr.profile_id
        WHERE pr.tenant_id = ${tenantId}
          AND pr.status IN ('requested', 'applied')
          AND m.to_address <> '[erased]'
          AND pi.identifier_type = 'email'
          AND pi.normalized_value = lower(btrim(m.to_address))
      )
  `) as CountRow[];

  // Issue #1161 (audit L-4 of PR #1272): the same two windows the purge uses.
  const reviewedCutoff = resolveEmailRetentionCutoff(
    now,
    EMAIL_PROVIDER_EVENT_DEFAULT_RETENTION_DAYS
  );
  const pendingCutoff = resolveEmailRetentionCutoff(
    now,
    EMAIL_PROVIDER_EVENT_PENDING_RETENTION_DAYS
  );
  const providerEvents = (await sql`
    SELECT count(*)::int AS total
    FROM awcms_email_provider_events
    WHERE tenant_id = ${tenantId}
      AND (
        (review_status <> 'pending' AND received_at < ${reviewedCutoff})
        OR received_at < ${pendingCutoff}
      )
  `) as CountRow[];

  // Issue #1829: the same window the purge uses.
  const testRecipientCutoff = resolveEmailRetentionCutoff(
    now,
    EMAIL_TEST_RECIPIENT_DEFAULT_RETENTION_DAYS
  );
  const testRecipients = (await sql`
    SELECT count(*)::int AS total
    FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId} AND created_at < ${testRecipientCutoff}
  `) as CountRow[];

  return {
    attempts: attempts[0]?.total ?? 0,
    messages: messages[0]?.total ?? 0,
    providerEvents: providerEvents[0]?.total ?? 0,
    testRecipients: testRecipients[0]?.total ?? 0
  };
}

/** The marker of the warning below; an operator's grep reads it. */
export const NOT_WORKER_ROLE_MARKER = "email.queue_purge.not_worker_role";

/**
 * Whether this job is running as the least-privilege `awcms_worker` (or a member
 * of it) rather than whatever `DATABASE_URL` names (audit LOW-2 of #1909).
 * Without `WORKER_DATABASE_URL` the "worker" client silently falls back to the
 * application role, and then the 30-day database floors that are keyed on the
 * worker (the test-recipient allow-list, `sql/735`) do not bind this job: the
 * job's own cut-offs are the only limit. The deployment still works, so it is a
 * warning, never a refusal, and the message names roles only.
 *
 * Returns the role the job runs as when it is NOT the worker, else `null`.
 */
export async function roleWhenNotWorker(sql: Bun.SQL): Promise<string | null> {
  const rows = (await sql`
    SELECT current_user::text AS role,
           (pg_has_role(current_user, 'awcms_worker', 'USAGE')
            AND NOT EXISTS (
              SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
            )) AS is_worker
  `) as { role: string; is_worker: boolean }[];

  return rows[0]?.is_worker === true ? null : (rows[0]?.role ?? "unknown");
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const sql = getWorkerDatabaseClient();
  const correlationId = crypto.randomUUID();
  const now = new Date();

  try {
    const notWorker = await roleWhenNotWorker(sql);

    if (notWorker !== null) {
      log(
        "warning",
        `${NOT_WORKER_ROLE_MARKER}: email:queue:purge is running as role "${notWorker}", not awcms_worker. Set WORKER_DATABASE_URL: the database floors keyed on the worker role (the test-recipient allow-list, sql/735) do not bind this job.`,
        { moduleKey: "email" }
      );
    }

    const tenants = await fetchRetentionTenants(sql);

    let totalAttempts = 0;
    let totalMessages = 0;
    let totalProviderEvents = 0;
    let totalTestRecipients = 0;
    let failedTenants = 0;

    for (const tenant of tenants) {
      if (dryRun) {
        // Counted INSIDE the tenant's own transaction (Issue #1829). The first
        // version counted on the bare pooled handle, with no RLS session
        // variable: every table here is FORCE RLS on the tenant GUC, so the
        // preview saw no rows and a dry run reported `0` over a backlog the real
        // run then deleted (found by running both against the same rows as the
        // real `awcms_worker` login). It writes nothing.
        try {
          const preview = await withTenantOrThrow(
            sql,
            tenant.id,
            (tx) => previewTenant(tx as unknown as Bun.SQL, tenant.id, now),
            { workClass: "maintenance" }
          );

          totalAttempts += preview.attempts;
          totalMessages += preview.messages;
          totalProviderEvents += preview.providerEvents;
          totalTestRecipients += preview.testRecipients;
        } catch (error) {
          // tx-swallow-ok: `withTenantOrThrow` already rolled its own tenant
          // transaction back when it threw; one tenant's failure must not stop
          // the preview of every other tenant, the same as the real run below.
          failedTenants += 1;
          logScriptFailure(
            `email:queue:purge tenant ${tenant.id} DRY RUN FAILED`,
            error
          );
        }

        continue;
      }

      try {
        for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
          const result = await purgeEmailQueue(
            sql,
            tenant.id,
            legalHoldGuardPortAdapter,
            { correlationId }
          );

          totalAttempts += result.purgedAttempts;
          totalMessages += result.purgedMessages;
          totalProviderEvents += result.purgedProviderEvents;
          totalTestRecipients += result.purgedTestRecipients;

          if (
            result.purgedAttempts +
              result.purgedMessages +
              result.purgedProviderEvents +
              result.purgedTestRecipients ===
            0
          ) {
            break;
          }
        }
      } catch (error) {
        // tx-swallow-ok: The handle here is a pooled client, not a transaction:
        // each `purgeEmailQueue` call opens its OWN tenant transaction, already
        // rolled back when it throws. One tenant's failure must not stop the
        // purge for every other tenant (Issue #1161).
        failedTenants += 1;
        logScriptFailure(`email:queue:purge tenant ${tenant.id} FAILED`, error);
      }
    }

    console.log(
      `email:queue:purge ${dryRun ? "DRY RUN" : "complete"} — ` +
        `correlationId=${correlationId} tenants=${tenants.length} ` +
        `attempts=${totalAttempts} messages=${totalMessages} ` +
        `providerEvents=${totalProviderEvents} ` +
        `testRecipients=${totalTestRecipients} failedTenants=${failedTenants}`
    );
  } catch (error) {
    // tx-swallow-ok: The handle here is a pooled client, not a transaction
    // (each statement autocommits), so a caught failure leaves nothing
    // aborted.
    logScriptFailure("email:queue:purge FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
