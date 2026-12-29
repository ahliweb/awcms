/**
 * Retention for the WhatsApp tables (Issue #963). This module's registered
 * "delegated" adopter for the `dataLifecycle` descriptors in `../module.ts`, in
 * the shape `push-delivery/application/push-queue-purge.ts` uses: bounded
 * batches, legal-hold gated, self-auditing.
 *
 * ## Why delegated and not `generic`
 *
 * When this was written the generic purge deleted by age alone; it can test the
 * state of a row since Issue #2434 (`purgeableRows`). Pointed at a QUEUE, age
 * alone deletes rows still waiting for delivery: a message stuck behind a
 * provider outage (or a reminder scheduled days ahead) for longer than the
 * retention window would be silently dropped, and look like housekeeping. Every
 * DELETE here names the TERMINAL statuses explicitly, and the cursor is
 * `updated_at` (the moment a row stopped moving), never age alone.
 *
 * ## It also EXPIRES stale messages (audit F5)
 *
 * A `security` message past its `expires_at` that nobody claims (the flag was
 * turned off, the breaker is open, the tenant is not being dispatched) would sit
 * in the queue with its OTP in `body` and `variables` indefinitely. This job
 * runs regardless of the flag, the breaker and the tenant's dispatch state, so
 * it is the backstop: any non-terminal row past its expiry becomes `expired` and
 * a secret-bearing one is cleared. It never deletes a waiting row.
 *
 * Attempts are purged before messages (FK order). Consents and suppressions are
 * NOT purged: they are privacy decisions, and deleting a suppression would
 * silently resume sending to someone who asked to stop.
 *
 * ## A restricted person is skipped (Issue #2463, ADR-0203)
 *
 * While a request to restrict is `requested` or `applied`, the attempts and the
 * messages that name that profile stay. The question is part of each DELETE,
 * before its LIMIT. Rows that name only a number, or a hash of one, cannot be
 * matched to a person. Expiry, and the clearing of secrets with it, goes on.
 */
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE,
  WHATSAPP_MESSAGE_FAILED_EVENT_TYPE
} from "../domain/whatsapp-events";
import { OUTCOME_UNKNOWN_FAILURE_CODE } from "../domain/whatsapp-provider-contract";
import { emitWhatsappMessageEvent } from "./whatsapp-event-emit";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import {
  WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
  WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY,
  WHATSAPP_MESSAGES_LIFECYCLE_KEY,
  WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY,
  WHATSAPP_WEBHOOK_RECEIPTS_LIFECYCLE_KEY
} from "../domain/whatsapp-lifecycle-keys";

export const WHATSAPP_MESSAGE_DEFAULT_RETENTION_DAYS = 30;
export const WHATSAPP_ATTEMPT_DEFAULT_RETENTION_DAYS = 30;
export const WHATSAPP_PURGE_BATCH_LIMIT = 5000;

const MODULE_KEY = "whatsapp_delivery";

export function resolveWhatsappRetentionCutoff(
  now: Date,
  retentionDays: number
): Date {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

export type PurgeWhatsappQueueOptions = {
  messageRetentionDays?: number;
  attemptRetentionDays?: number;
  batchLimit?: number;
  now?: Date;
  correlationId?: string;
};

export type PurgeWhatsappQueueResult = {
  purgedAttempts: number;
  purgedMessages: number;
  /** Non-terminal rows past their expiry that were marked `expired` (secrets cleared). */
  expiredMessages: number;
  /** Issue #2324: abandoned `at_most_once` sends past their expiry, ended `failed` with `outcome_unknown`. */
  outcomeUnknownMessages: number;
  /** Issue #1143: 24-hour service windows closed for more than a day. */
  purgedServiceWindows: number;
  /** Issue #1143: webhook body hashes older than Meta's retry period plus a day. */
  purgedWebhookReceipts: number;
  /** Issue #2359: requests for files people sent, a day after Meta deleted the file. */
  purgedMediaRequests: number;
};

/** Issue #1143. */
export const WHATSAPP_SERVICE_WINDOW_RETENTION_DAYS = 2;
export const WHATSAPP_WEBHOOK_RECEIPT_RETENTION_DAYS = 8;
/** Issue #2359. */
export const WHATSAPP_MEDIA_REQUEST_RETENTION_DAYS = 8;

type IdRow = { id: string };

export async function purgeWhatsappQueue(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeWhatsappQueueOptions = {}
): Promise<PurgeWhatsappQueueResult> {
  const now = options.now ?? new Date();
  const batchLimit = options.batchLimit ?? WHATSAPP_PURGE_BATCH_LIMIT;
  const messageCutoff = resolveWhatsappRetentionCutoff(
    now,
    options.messageRetentionDays ?? WHATSAPP_MESSAGE_DEFAULT_RETENTION_DAYS
  );
  const attemptCutoff = resolveWhatsappRetentionCutoff(
    now,
    options.attemptRetentionDays ?? WHATSAPP_ATTEMPT_DEFAULT_RETENTION_DAYS
  );

  const windowCutoff = resolveWhatsappRetentionCutoff(
    now,
    WHATSAPP_SERVICE_WINDOW_RETENTION_DAYS
  );
  const receiptCutoff = resolveWhatsappRetentionCutoff(
    now,
    WHATSAPP_WEBHOOK_RECEIPT_RETENTION_DAYS
  );
  const mediaRequestCutoff = resolveWhatsappRetentionCutoff(
    now,
    WHATSAPP_MEDIA_REQUEST_RETENTION_DAYS
  );

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const result: PurgeWhatsappQueueResult = {
        purgedAttempts: 0,
        purgedMessages: 0,
        expiredMessages: 0,
        outcomeUnknownMessages: 0,
        purgedServiceWindows: 0,
        purgedWebhookReceipts: 0,
        purgedMediaRequests: 0
      };

      // Issue #1938: the SHARED tenant retention lock goes FIRST in this
      // transaction, before the expiry statement below takes any row lock. The
      // legal-hold checks further down are only trustworthy under it (see
      // `legalHoldGuardPortAdapter`), and acquiring it ahead of every row lock
      // keeps the lock order the same in every sweep: retention lock, then rows.
      await lockTenantRetentionShared(tx, tenantId);

      // Not legal-hold gated: this changes a row's state and clears a secret, it
      // deletes nothing.
      // An `at_most_once` row whose send had begun may have arrived, so it is
      // not called expired (Issue #2324).
      const ended = (await tx`
        UPDATE awcms_whatsapp_messages
        SET status = CASE WHEN status = 'sending' AND send_started_at IS NOT NULL
                          THEN 'failed' ELSE 'expired' END,
            next_attempt_at = NULL,
            failure_code = CASE
              WHEN status = 'sending' AND send_started_at IS NOT NULL
              THEN ${OUTCOME_UNKNOWN_FAILURE_CODE} ELSE 'expired' END,
            last_error = CASE
              WHEN status = 'sending' AND send_started_at IS NOT NULL
              THEN 'The provider may have received this message; it was not sent again, to avoid a duplicate.'
              ELSE 'Message passed its expiry before it was sent.' END,
            body = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '' ELSE body END,
            variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb
                             ELSE variables END,
            updated_at = now()
        WHERE id IN (
          SELECT id FROM awcms_whatsapp_messages
          WHERE tenant_id = ${tenantId} AND expires_at IS NOT NULL
            AND expires_at <= ${now}
            AND (status IN ('queued', 'retry_wait')
                 OR (status = 'sending' AND next_attempt_at <= ${now}))
          ORDER BY expires_at ASC
          LIMIT ${batchLimit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, template_key, purpose, recipient_masked, correlation_id,
                  sender_account_id, status, failure_code
      `) as {
        id: string;
        template_key: string;
        purpose: string;
        recipient_masked: string;
        correlation_id: string | null;
        sender_account_id: string | null;
        status: "expired" | "failed";
        failure_code: string;
      }[];

      for (const row of ended) {
        await emitWhatsappMessageEvent(
          tx,
          tenantId,
          row.status === "expired"
            ? WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE
            : WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
          {
            messageId: row.id,
            templateKey: row.template_key,
            purpose: row.purpose,
            recipientMasked: row.recipient_masked,
            status: row.status,
            failureCode: row.failure_code,
            ...(row.status === "failed"
              ? { senderAccountId: row.sender_account_id }
              : {}),
            correlationId: row.correlation_id
          }
        );
      }

      result.expiredMessages = ended.filter(
        (row) => row.status === "expired"
      ).length;
      result.outcomeUnknownMessages = ended.length - result.expiredMessages;

      if (
        !(await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          WHATSAPP_ATTEMPTS_LIFECYCLE_KEY
        ))
      ) {
        const deleted = (await tx`
          DELETE FROM awcms_whatsapp_delivery_attempts
          WHERE id IN (
            SELECT a.id FROM awcms_whatsapp_delivery_attempts a
            WHERE a.tenant_id = ${tenantId} AND a.created_at < ${attemptCutoff}
              -- Issue #2463: the person the message was for is restricted.
              AND NOT EXISTS (
                SELECT 1 FROM awcms_whatsapp_messages m
                JOIN awcms_processing_restrictions pr
                  ON pr.tenant_id = m.tenant_id AND pr.profile_id = m.profile_id
                WHERE m.tenant_id = a.tenant_id AND m.id = a.message_id
                  AND pr.status IN ('requested', 'applied')
              )
            ORDER BY a.created_at ASC
            LIMIT ${batchLimit}
          )
          RETURNING id
        `) as IdRow[];

        result.purgedAttempts = deleted.length;
      }

      // TERMINAL only: `queued`/`retry_wait`/`sending` are work, not history,
      // however old they are.
      if (
        !(await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          WHATSAPP_MESSAGES_LIFECYCLE_KEY
        ))
      ) {
        const deleted = (await tx`
          DELETE FROM awcms_whatsapp_messages
          WHERE id IN (
            SELECT m.id FROM awcms_whatsapp_messages m
            WHERE m.tenant_id = ${tenantId}
              AND m.status IN ('sent', 'failed', 'cancelled', 'expired')
              AND m.updated_at < ${messageCutoff}
              -- Issue #2463: a message that names no profile is not matched.
              AND NOT EXISTS (
                SELECT 1 FROM awcms_processing_restrictions pr
                WHERE pr.tenant_id = m.tenant_id AND pr.profile_id = m.profile_id
                  AND pr.status IN ('requested', 'applied')
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_whatsapp_delivery_attempts a
                WHERE a.tenant_id = m.tenant_id AND a.message_id = m.id
              )
            ORDER BY m.updated_at ASC
            LIMIT ${batchLimit}
          )
          RETURNING id
        `) as IdRow[];

        result.purgedMessages = deleted.length;
      }

      // Issue #1143: a 24-hour window closed long ago decides nothing. Kept
      // two days, so a dispatch racing the purge still reads a closed window
      // as closed rather than missing (both answer "closed").
      if (
        !(await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY
        ))
      ) {
        const deleted = (await tx`
          DELETE FROM awcms_whatsapp_service_windows
          WHERE (tenant_id, sender_account_id, recipient_hash) IN (
            SELECT tenant_id, sender_account_id, recipient_hash
            FROM awcms_whatsapp_service_windows
            WHERE tenant_id = ${tenantId} AND last_inbound_at < ${windowCutoff}
            ORDER BY last_inbound_at ASC
            LIMIT ${batchLimit}
          )
          RETURNING tenant_id
        `) as unknown[];

        result.purgedServiceWindows = deleted.length;
      }

      // Issue #1143: a receipt only has to outlive Meta's retry period (up to
      // seven days); after that a replay would be refused by nothing but the
      // forward-only status rules, which is why it is kept a day longer.
      if (
        !(await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          WHATSAPP_WEBHOOK_RECEIPTS_LIFECYCLE_KEY
        ))
      ) {
        const deleted = (await tx`
          DELETE FROM awcms_whatsapp_webhook_receipts
          WHERE id IN (
            SELECT id FROM awcms_whatsapp_webhook_receipts
            WHERE tenant_id = ${tenantId} AND received_at < ${receiptCutoff}
            ORDER BY received_at ASC
            LIMIT ${batchLimit}
          )
          RETURNING id
        `) as IdRow[];

        result.purgedWebhookReceipts = deleted.length;
      }

      // Issue #2359: whatever its status. Even one that still waits is over by
      // now, because Meta keeps a file for seven days.
      if (
        !(await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY
        ))
      ) {
        const deleted = (await tx`
          DELETE FROM awcms_whatsapp_media_requests
          WHERE id IN (
            SELECT id FROM awcms_whatsapp_media_requests
            WHERE tenant_id = ${tenantId} AND created_at < ${mediaRequestCutoff}
            ORDER BY created_at ASC
            LIMIT ${batchLimit}
          )
          RETURNING id
        `) as IdRow[];

        result.purgedMediaRequests = deleted.length;
      }

      const total =
        result.purgedAttempts +
        result.purgedMessages +
        result.expiredMessages +
        result.outcomeUnknownMessages +
        result.purgedServiceWindows +
        result.purgedWebhookReceipts +
        result.purgedMediaRequests;

      if (total > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: MODULE_KEY,
          action: "purge",
          resourceType: "whatsapp_queue",
          severity: "warning",
          message: `Expired or purged ${total} WhatsApp delivery row(s) past expiry or retention.`,
          attributes: {
            purgedAttempts: result.purgedAttempts,
            purgedMessages: result.purgedMessages,
            expiredMessages: result.expiredMessages,
            outcomeUnknownMessages: result.outcomeUnknownMessages,
            purgedServiceWindows: result.purgedServiceWindows,
            purgedWebhookReceipts: result.purgedWebhookReceipts,
            purgedMediaRequests: result.purgedMediaRequests,
            messageCutoffIso: messageCutoff.toISOString(),
            attemptCutoffIso: attemptCutoff.toISOString()
          },
          correlationId: options.correlationId
        });
      }

      return result;
    },
    { workClass: "maintenance" }
  );
}
