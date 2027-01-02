/**
 * Comment retention / anonymization sweep (ADR-0041, ported from awcms-micro
 * Issue #271). Runs as the
 * least-privilege worker role (`bun run comments:retention`). Two bounded passes
 * per tenant:
 *
 *   1. `anonymizeAgedComments` — for comments older than the retention cutoff,
 *      NULLs the author identity fields (display name, email hash/mask, ip/ua
 *      hash, fingerprint) while RETAINING the row + body + moderation history —
 *      soft-privacy minimization, not deletion (append-only history stays
 *      coherent), and APPENDS an `anonymize` moderation event per affected comment
 *      so the history records why the identity fields went blank. SKIPPED
 *      entirely for a tenant whose comment content descriptor is under an
 *      active legal hold (legal hold overrides retention, ADR-0037).
 *   2. `purgeUnconfirmedReplySubscriptions` — deletes double-opt-in subscriptions
 *      never confirmed within the confirmation window (they can never be used to
 *      notify, so retaining a recipient reference serves no purpose). A row ended
 *      by its unsubscribe link is not one of them (Issue #2592).
 *
 * A registered author whose processing is restricted is skipped by pass 1
 * (Issue #2463, ADR-0203): while a request is `requested` or `applied`, the
 * comments that name that account keep their identity fields. The question is
 * part of the statement that picks the batch, so when it cannot be answered
 * nothing is anonymized. An anonymous comment names no account and is
 * anonymized by age, whoever wrote it. Subscriptions and reports name no
 * account either. A comment the subject erasure already marked (`[erased]` in
 * the server-computed `author_ip_hash`) is not held: a restriction never delays
 * an erasure the person asked for (ADR-0203 section 6).
 *
 * Two more passes own the abuse-report ledger (`awcms_comments_reports`, Issue
 * #1933, sql/985): `anonymizeResolvedReports` (90 days after the report was
 * CREATED, any status, `open` included) and `purgeResolvedReports` (395 days,
 * "13 months", after the report was RESOLVED; an `open` report is never
 * deleted).
 *
 * The `abuse_events` and confirmed-but-stale `reply_subscriptions` age-based
 * purge is handled by the `data_lifecycle` generic engine via the descriptors in
 * `module.ts` — this job owns only the anonymization + unconfirmed cleanup that
 * the generic engine cannot express.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import {
  REPORT_ANONYMIZE_AFTER_DAYS,
  REPORT_DELETE_AFTER_DAYS
} from "../domain/report-retention-windows";
import {
  COMMENTS_CONTENT_LIFECYCLE_KEY,
  COMMENTS_REPORTS_LIFECYCLE_KEY
} from "../module";

export const COMMENTS_DEFAULT_ANONYMIZE_DAYS = 365;

/**
 * The one place a retention cutoff is computed here, shared by the real sweeps
 * and by `--dry-run`'s preview, so a preview cannot drift from what a real run
 * treats as past retention (same reason `logging`'s
 * `resolveAuditRetentionCutoff` exists).
 */
export function resolveCommentsRetentionCutoff(
  now: Date,
  retentionDays: number
): Date {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}
export const COMMENTS_UNCONFIRMED_SUBSCRIPTION_DAYS = 7;

export type AnonymizeResult = {
  anonymizedCount: number;
  skippedForLegalHold: boolean;
  cutoff: Date;
};

/** Anonymize author identity on comments older than the cutoff (honor legal hold). */
export async function anonymizeAgedComments(
  tx: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: { retentionDays: number; now?: Date; batchLimit?: number }
): Promise<AnonymizeResult> {
  const now = options.now ?? new Date();
  const cutoff = resolveCommentsRetentionCutoff(now, options.retentionDays);

  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    COMMENTS_CONTENT_LIFECYCLE_KEY
  );
  if (held) {
    return { anonymizedCount: 0, skippedForLegalHold: true, cutoff };
  }

  const batchLimit = Math.min(Math.max(1, options.batchLimit ?? 1000), 5000);
  const rows = (await tx`
    WITH candidates AS (
      SELECT c.id FROM awcms_comments_comments c
      WHERE c.tenant_id = ${tenantId}
        AND c.created_at < ${cutoff}
        AND (c.author_email_hash IS NOT NULL
             OR c.author_ip_hash IS NOT NULL
             OR c.author_display_name IS NOT NULL)
        -- Issue #2463: the registered author is restricted, and the comment was
        -- not erased at their request.
        AND (c.author_ip_hash = '[erased]' OR NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          JOIN awcms_identities i
            ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
          JOIN awcms_tenant_users tu
            ON tu.tenant_id = i.tenant_id AND tu.identity_id = i.id
          WHERE pr.tenant_id = ${tenantId}
            AND pr.status IN ('requested', 'applied')
            AND tu.id = c.author_user_id
        ))
      ORDER BY c.created_at
      LIMIT ${batchLimit}
    )
    UPDATE awcms_comments_comments c
    SET author_display_name = NULL,
        author_email_hash = NULL,
        author_email_masked = NULL,
        author_ip_hash = NULL,
        user_agent_hash = NULL,
        content_fingerprint = NULL,
        updated_at = now()
    FROM candidates
    WHERE c.id = candidates.id AND c.tenant_id = ${tenantId}
    RETURNING c.id
  `) as { id: string }[];

  // Append-only provenance for the anonymization. Without it, a reader of the
  // moderation history sees identity fields that are simply blank, with nothing
  // distinguishing "never supplied" from "erased by retention". The `anonymize`
  // action exists in the sql/066 CHECK for exactly this row, and it is why the
  // worker holds INSERT on this table in `WORKER_ROLE_GRANTS`.
  if (rows.length > 0) {
    const anonymizedIds = rows.map((row) => row.id);
    await tx`
      INSERT INTO awcms_comments_moderation_events
        (tenant_id, comment_id, action, actor_kind, note)
      SELECT ${tenantId}, unnest(${tx.array(anonymizedIds, "uuid")}::uuid[]),
             'anonymize', 'system', 'Author identity anonymized by the retention sweep'
    `;
  }

  return {
    anonymizedCount: rows.length,
    skippedForLegalHold: false,
    cutoff
  };
}

export type PurgeSubscriptionsResult = { purgedCount: number; cutoff: Date };

/** Delete unconfirmed reply subscriptions older than the confirmation window. */
export async function purgeUnconfirmedReplySubscriptions(
  tx: Bun.SQL,
  tenantId: string,
  options: { unconfirmedDays?: number; now?: Date; batchLimit?: number } = {}
): Promise<PurgeSubscriptionsResult> {
  const now = options.now ?? new Date();
  const days =
    options.unconfirmedDays ?? COMMENTS_UNCONFIRMED_SUBSCRIPTION_DAYS;
  const cutoff = resolveCommentsRetentionCutoff(now, days);
  const batchLimit = Math.min(Math.max(1, options.batchLimit ?? 1000), 5000);

  const rows = (await tx`
    WITH candidates AS (
      SELECT id FROM awcms_comments_reply_subscriptions
      WHERE tenant_id = ${tenantId}
        AND confirmed = false
        -- An ended row stays: it holds no address, and it keeps the public
        -- form from starting mail to that address again (Issue #2592).
        AND ended_at IS NULL
        AND created_at < ${cutoff}
      ORDER BY created_at
      LIMIT ${batchLimit}
    )
    DELETE FROM awcms_comments_reply_subscriptions s
    USING candidates
    WHERE s.id = candidates.id AND s.tenant_id = ${tenantId}
    RETURNING s.id
  `) as { id: string }[];

  return { purgedCount: rows.length, cutoff };
}

export type CommentsRetentionPreview = {
  wouldAnonymize: number;
  skippedForLegalHold: boolean;
  wouldPurgeSubscriptions: number;
  anonymizeCutoff: Date;
  subscriptionCutoff: Date;
};

/**
 * Read-only preview for `--dry-run`. Counts what each pass would touch and
 * changes nothing — no UPDATE, no DELETE, and no `anonymize` moderation event.
 *
 * Asks the SAME legal-hold guard the real sweep asks, and reports the answer:
 * a held descriptor makes a real run anonymize nothing, so a preview that
 * ignored the hold would report a backlog no run would ever act on. Unbounded
 * by `batchLimit` on purpose — an operator wants the backlog, not one batch.
 */
export async function previewCommentsRetention(
  tx: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: { retentionDays: number; unconfirmedDays?: number; now?: Date }
): Promise<CommentsRetentionPreview> {
  const now = options.now ?? new Date();
  const anonymizeCutoff = resolveCommentsRetentionCutoff(
    now,
    options.retentionDays
  );
  const subscriptionCutoff = resolveCommentsRetentionCutoff(
    now,
    options.unconfirmedDays ?? COMMENTS_UNCONFIRMED_SUBSCRIPTION_DAYS
  );

  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    COMMENTS_CONTENT_LIFECYCLE_KEY
  );

  const anonymizeRows = held
    ? [{ count: 0 }]
    : ((await tx`
        SELECT count(*)::int AS count
        FROM awcms_comments_comments c
        WHERE c.tenant_id = ${tenantId}
          AND c.created_at < ${anonymizeCutoff}
          AND (c.author_email_hash IS NOT NULL
               OR c.author_ip_hash IS NOT NULL
               OR c.author_display_name IS NOT NULL)
          AND (c.author_ip_hash = '[erased]' OR NOT EXISTS (
            SELECT 1 FROM awcms_processing_restrictions pr
            JOIN awcms_identities i
              ON i.tenant_id = pr.tenant_id AND i.profile_id = pr.profile_id
            JOIN awcms_tenant_users tu
              ON tu.tenant_id = i.tenant_id AND tu.identity_id = i.id
            WHERE pr.tenant_id = ${tenantId}
              AND pr.status IN ('requested', 'applied')
              AND tu.id = c.author_user_id
          ))
      `) as { count: number }[]);

  const subscriptionRows = (await tx`
    SELECT count(*)::int AS count
    FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId}
      AND confirmed = false
      AND ended_at IS NULL
      AND created_at < ${subscriptionCutoff}
  `) as { count: number }[];

  return {
    wouldAnonymize: anonymizeRows[0]?.count ?? 0,
    skippedForLegalHold: held,
    wouldPurgeSubscriptions: subscriptionRows[0]?.count ?? 0,
    anonymizeCutoff,
    subscriptionCutoff
  };
}

export type ReportRetentionResult = {
  count: number;
  skippedForLegalHold: boolean;
};

/**
 * Anonymise abuse reports created more than `REPORT_ANONYMIZE_AFTER_DAYS` ago
 * (Issue #1933, owner decision of 10 December 2026): `detail` (free text the
 * reporter typed) is emptied and `reporter_ip_hash` is replaced by
 * `anonymized:<uuid>`. The clock is `created_at` and the status is irrelevant:
 * an `open` report is anonymised too (it is only never DELETED).
 *
 * The replacement is not NULL (the column is NOT NULL) and not one constant
 * (the dedup unique index would collide on the second report of a comment with
 * the same reason); it is unique per row and can never be mistaken for a real
 * `sha256:<hex>` address hash. "Already anonymised" is read from the data (the
 * prefix), so a re-run, or a restored backup, is picked up again.
 *
 * The database clock decides (`now()`), as the sql/985 guard compares with it: a
 * JS clock would test the skew between two clocks. The statement returns ids
 * only, never the values it erased.
 */
export async function anonymizeResolvedReports(
  tx: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: { batchLimit?: number } = {}
): Promise<ReportRetentionResult> {
  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    COMMENTS_REPORTS_LIFECYCLE_KEY
  );

  if (held) return { count: 0, skippedForLegalHold: true };

  const batchLimit = Math.min(Math.max(1, options.batchLimit ?? 1000), 5000);
  const rows = (await tx`
    WITH candidates AS (
      SELECT id FROM awcms_comments_reports
      WHERE tenant_id = ${tenantId}
        AND reporter_ip_hash NOT LIKE 'anonymized:%'
        AND created_at < now() - make_interval(days => ${REPORT_ANONYMIZE_AFTER_DAYS})
      ORDER BY created_at
      LIMIT ${batchLimit}
    )
    UPDATE awcms_comments_reports r
    SET detail = NULL,
        reporter_ip_hash = 'anonymized:' || gen_random_uuid()::text
    FROM candidates
    WHERE r.id = candidates.id AND r.tenant_id = ${tenantId}
    RETURNING r.id
  `) as { id: string }[];

  return { count: rows.length, skippedForLegalHold: false };
}

/**
 * Delete abuse reports resolved (`reviewed` or `dismissed`) more than
 * `REPORT_DELETE_AFTER_DAYS` ago (Issue #1933). Only a RESOLVED report is
 * deleted, named by the positive status list rather than "not open"; an `open`
 * report is never deleted, whatever its age. The same 395 is the floor of the
 * worker's RESTRICTIVE DELETE policy (sql/985).
 */
export async function purgeResolvedReports(
  tx: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: { batchLimit?: number } = {}
): Promise<ReportRetentionResult> {
  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    COMMENTS_REPORTS_LIFECYCLE_KEY
  );

  if (held) return { count: 0, skippedForLegalHold: true };

  const batchLimit = Math.min(Math.max(1, options.batchLimit ?? 1000), 5000);
  const rows = (await tx`
    WITH candidates AS (
      SELECT id FROM awcms_comments_reports
      WHERE tenant_id = ${tenantId}
        AND status IN ('reviewed', 'dismissed')
        AND resolved_at < now() - make_interval(days => ${REPORT_DELETE_AFTER_DAYS})
      ORDER BY resolved_at
      LIMIT ${batchLimit}
    )
    DELETE FROM awcms_comments_reports r
    USING candidates
    WHERE r.id = candidates.id AND r.tenant_id = ${tenantId}
    RETURNING r.id
  `) as { id: string }[];

  return { count: rows.length, skippedForLegalHold: false };
}

export type ReportRetentionPreview = {
  wouldAnonymize: number;
  wouldDelete: number;
  skippedForLegalHold: boolean;
};

/**
 * Read-only preview of the two report passes for `--dry-run`: counts only, no
 * UPDATE and no DELETE. Asks the SAME legal-hold guard the real passes ask.
 * The sweep runs the delete pass BEFORE the anonymise pass, so a report old
 * enough to be deleted is never rewritten first; the anonymise count here
 * therefore excludes it, and a real run's two numbers match the two counts.
 */
export async function previewResolvedReports(
  tx: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<ReportRetentionPreview> {
  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    tenantId,
    COMMENTS_REPORTS_LIFECYCLE_KEY
  );

  if (held) {
    return { wouldAnonymize: 0, wouldDelete: 0, skippedForLegalHold: true };
  }

  const rows = (await tx`
    SELECT
      count(*) FILTER (
        WHERE reporter_ip_hash NOT LIKE 'anonymized:%'
          AND created_at < now() - make_interval(days => ${REPORT_ANONYMIZE_AFTER_DAYS})
          AND NOT (
            status IN ('reviewed', 'dismissed')
            AND resolved_at < now() - make_interval(days => ${REPORT_DELETE_AFTER_DAYS})
          )
      )::int AS would_anonymize,
      count(*) FILTER (
        WHERE status IN ('reviewed', 'dismissed')
          AND resolved_at < now() - make_interval(days => ${REPORT_DELETE_AFTER_DAYS})
      )::int AS would_delete
    FROM awcms_comments_reports
    WHERE tenant_id = ${tenantId}
  `) as { would_anonymize: number; would_delete: number }[];

  return {
    wouldAnonymize: rows[0]?.would_anonymize ?? 0,
    wouldDelete: rows[0]?.would_delete ?? 0,
    skippedForLegalHold: false
  };
}
