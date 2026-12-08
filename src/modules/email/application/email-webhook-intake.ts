/**
 * Mailketing webhook intake in ADR-0151 `strict` mode (Issue #1161), as two
 * short tenant transactions:
 *
 *   phase 1  `verifyMailketingCallback`   the tenant is opened FROM the token;
 *                                          tenant active, `email` enabled, the
 *                                          subscription live on a CONNECTED
 *                                          Mailketing `esp_account`, and the
 *                                          secret's hash equal (constant time)
 *   phase 2  `recordMailketingEvents`     bind each event to OUR message, then
 *                                          insert it into the quarantine ledger
 *                                          (replay collapses on the dedupe key)
 *
 * ## What an event can change: nothing but the ledger
 *
 * The callback is UNAUTHENTICATED (Mailketing documents no signature; see
 * `domain/mailketing-webhook.ts`). So no event here writes a message status, a
 * suppression, a newsletter subscriber, consent or a customer. A bounce or an
 * unsubscribe waits as `pending` for an operator (`provider-event-directory`).
 *
 * ## Binding: only this account's own messages
 *
 * An event is kept only when it names a message THIS tenant sent through a
 * sender identity whose parent is THIS Mailketing account:
 *
 * - `bounce`, `open`, `delivered` carry the provider message id we stored after
 *   acceptance (ADR-0151 M2); the row must also be addressed to the reported
 *   recipient. An id we did not issue, another account's id, another tenant's
 *   id, or a mismatched recipient is DISCARDED (counted, not stored).
 * - `click` and `unsubscribe` carry no id (the vendor's payload); they are kept
 *   only when this account sent that recipient a message in the last 30 days.
 *
 * The deployment sender (env token, `sender_account_id IS NULL`) has no
 * account to hang a callback on and is not covered: binding across tenants by
 * a provider id alone is exactly what this refuses to do.
 *
 * ## The recipient hash is KEYED (Issue #1663, ADR-0179)
 *
 * The event's recipient is hashed under the active key of
 * `EMAIL_RECIPIENT_HASH_KEYS` and that is what the ledger row stores. A message
 * is bound under EVERY form its address may carry (each ring key and the
 * pre-#1663 unkeyed value), because the message may have been queued before the
 * ring existed or under an older key. With no usable ring the whole request
 * fails (the route answers 503 and the provider retries): nothing is recorded
 * under an unkeyed hash.
 *
 * ## Every pre-proof failure is the same failure
 *
 * A malformed token, an unknown tenant or subscription, a wrong secret, a
 * revoked subscription, a disconnected account, a disabled module: phase 1
 * returns `null` for all of them, after the same reads and the same hash
 * comparison.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  buildEmailRecipientHashes,
  emailRecipientHashListParam,
  requireEmailRecipientRing,
  type EmailRecipientHashes
} from "../domain/email-recipient-hash";
import {
  callbackHashesEqual,
  DUMMY_CALLBACK_HASH,
  hashCallbackSecret,
  parseReportedAt,
  providerEventDedupeKey,
  reportedDay,
  type IgnoredEventReason,
  type ParsedCallbackToken,
  type ParsedProviderEvent
} from "../domain/mailketing-webhook";
import {
  resolveEmailWebhookAutoSuppressPerHour,
  resolveEmailWebhookAutoUnsubscribe,
  resolveEmailWebhookMaxPending,
  resolveEmailWebhookMode,
  type EmailWebhookMode
} from "../domain/email-webhook-config";
import { resolveSoftBounceThreshold } from "../domain/suppression-policy";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { applySuppressionFromEvent } from "./provider-event-directory";
import type { EmailWebhookSubscriptionDirectory } from "../infrastructure/channel-account-loaders";

const EMAIL_MODULE_KEY = "email";
const RECIPIENT_ONLY_WINDOW_DAYS = 30;

export type VerifiedMailketingCallback = {
  tenantId: string;
  subscriptionId: string;
  espAccountId: string;
};

export async function verifyMailketingCallback(
  sql: Bun.SQL,
  token: ParsedCallbackToken,
  directory: EmailWebhookSubscriptionDirectory
): Promise<VerifiedMailketingCallback | null> {
  return withTenantOrThrow(sql, token.tenantId, async (tx) => {
    // One read for the tenant and the module switch (the registry read the
    // telegram webhook uses: no tenant_modules row means enabled).
    const tenantRows = (await tx`
      SELECT t.status,
             COALESCE((SELECT m.enabled FROM awcms_tenant_modules m
                       WHERE m.tenant_id = t.id
                         AND m.module_key = ${EMAIL_MODULE_KEY}), true) AS module_enabled
      FROM awcms_tenants t
      WHERE t.id = ${token.tenantId}
    `) as { status: string; module_enabled: boolean }[];
    const subscription =
      await directory.fetchWebhookSubscriptionForVerification(
        tx,
        token.tenantId,
        token.subscriptionId,
        { provider: "mailketing", accountKind: "esp_account" }
      );

    // Always computed, always compared.
    const matches = callbackHashesEqual(
      subscription?.callbackTokenHash ?? DUMMY_CALLBACK_HASH,
      hashCallbackSecret(token.tenantId, token.subscriptionId, token.secret)
    );

    const accepted =
      subscription !== null &&
      matches &&
      subscription.live &&
      subscription.verificationMode === "unauthenticated" &&
      tenantRows[0]?.status === "active" &&
      tenantRows[0]?.module_enabled === true;

    if (!accepted || !subscription) return null;

    return {
      tenantId: token.tenantId,
      subscriptionId: subscription.id,
      espAccountId: subscription.accountId
    };
  });
}

export type MailketingIntakeResult = {
  recorded: number;
  duplicate: number;
  unmatched: number;
  stale: number;
  /** Pending (reviewable) events refused because the tenant's review queue is full. */
  quotaExceeded: number;
  /** `restrictive-only`: events that added a suppression by themselves. */
  autoSuppressed: number;
  /** `restrictive-only`: eligible events left pending (below the soft-bounce threshold, or past the hourly cap). */
  autoSuppressDeferred: number;
  ignored: Record<IgnoredEventReason, number>;
};

export function emptyIntakeResult(): MailketingIntakeResult {
  return {
    recorded: 0,
    duplicate: 0,
    unmatched: 0,
    stale: 0,
    quotaExceeded: 0,
    autoSuppressed: 0,
    autoSuppressDeferred: 0,
    ignored: { newsubscriber_ignored: 0, unknown_type: 0, invalid_event: 0 }
  };
}

async function bindByProviderMessageId(
  tx: Bun.SQL,
  callback: VerifiedMailketingCallback,
  providerMessageId: string,
  recipientHashes: EmailRecipientHashes
): Promise<string | null> {
  const rows = (await tx`
    SELECT m.id
    FROM awcms_email_messages m
    JOIN awcms_channel_accounts s
      ON s.tenant_id = m.tenant_id AND s.id = m.sender_account_id
    WHERE m.tenant_id = ${callback.tenantId}
      AND m.provider_message_id = ${providerMessageId}
      AND m.sender_account_id IS NOT NULL
      AND m.to_address_hash = ANY(string_to_array(${emailRecipientHashListParam(recipientHashes)}, ','))
      AND m.status = 'sent'
      AND s.parent_account_id = ${callback.espAccountId}
    LIMIT 1
  `) as { id: string }[];

  return rows[0]?.id ?? null;
}

/**
 * Whether this recipient-only event (click, unsubscribe) is already recorded for
 * the same (account, type, recipient, UTC day) under ANY form of the recipient's
 * hash. The dedupe key carries only the ACTIVE key's hash, so across a rotation
 * the same event reported twice in one day would otherwise get two different
 * keys and be stored twice (and the second would spend pending quota; audit L-2
 * of #1828, Issue #1829). The key still collapses the same-form repeat; this
 * closes the cross-form one.
 */
async function recipientOnlyEventSeen(
  tx: Bun.SQL,
  callback: VerifiedMailketingCallback,
  type: "click" | "unsubscribe",
  recipientHashes: EmailRecipientHashes,
  day: string
): Promise<boolean> {
  const start = new Date(`${day}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_email_provider_events
    WHERE tenant_id = ${callback.tenantId}
      AND esp_account_id = ${callback.espAccountId}
      AND event_type = ${type}
      AND recipient_hash = ANY(string_to_array(${emailRecipientHashListParam(recipientHashes)}, ','))
      AND provider_reported_at >= ${start}
      AND provider_reported_at < ${end}
    LIMIT 1
  `) as { present: number }[];

  return rows.length > 0;
}

async function bindByRecipient(
  tx: Bun.SQL,
  callback: VerifiedMailketingCallback,
  recipientHashes: EmailRecipientHashes
): Promise<string | null> {
  const rows = (await tx`
    SELECT m.id
    FROM awcms_email_messages m
    JOIN awcms_channel_accounts s
      ON s.tenant_id = m.tenant_id AND s.id = m.sender_account_id
    WHERE m.tenant_id = ${callback.tenantId}
      AND m.to_address_hash = ANY(string_to_array(${emailRecipientHashListParam(recipientHashes)}, ','))
      AND m.sender_account_id IS NOT NULL
      AND m.status = 'sent'
      AND m.sent_at > now() - make_interval(days => ${RECIPIENT_ONLY_WINDOW_DAYS})
      AND s.parent_account_id = ${callback.espAccountId}
    ORDER BY m.sent_at DESC
    LIMIT 1
  `) as { id: string }[];

  return rows[0]?.id ?? null;
}

export type RestrictiveIntakePolicy = {
  mode: EmailWebhookMode;
  autoSuppressPerHour: number;
  softBounceThreshold: number;
  /** `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE`: also act on an unsubscribe (default false). */
  autoUnsubscribe: boolean;
};

export function resolveRestrictiveIntakePolicy(
  env: NodeJS.ProcessEnv = process.env
): RestrictiveIntakePolicy {
  return {
    mode: resolveEmailWebhookMode(env),
    autoSuppressPerHour: resolveEmailWebhookAutoSuppressPerHour(env),
    softBounceThreshold: resolveSoftBounceThreshold(env),
    autoUnsubscribe: resolveEmailWebhookAutoUnsubscribe(env)
  };
}

/**
 * Phase 2: one transaction for the whole request. Returns counts only: never a
 * recipient, never a message id (the provider is the caller, and it learns
 * nothing it did not send).
 */
export async function recordMailketingEvents(
  sql: Bun.SQL,
  callback: VerifiedMailketingCallback,
  events: readonly ParsedProviderEvent[],
  directory: EmailWebhookSubscriptionDirectory,
  now: Date = new Date(),
  maxPending: number = resolveEmailWebhookMaxPending(),
  policy: RestrictiveIntakePolicy = resolveRestrictiveIntakePolicy()
): Promise<MailketingIntakeResult> {
  const result = emptyIntakeResult();
  // Before any statement: no usable ring fails the request (503, the provider
  // retries) instead of recording a recipient under an unkeyed hash.
  const ring = requireEmailRecipientRing();

  return withTenantOrThrow(sql, callback.tenantId, async (tx) => {
    // One per-tenant advisory lock for the whole request (held to commit), so
    // the two bounds below are HARD under concurrency: a second request for the
    // same tenant waits here and counts only after the first one committed.
    // Taken after the token proof (phase 1), so it is not an unauthenticated
    // lever; the transaction is short (at most 25 events, no provider call).
    await tx`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`email_webhook_intake:${callback.tenantId}`}, 0)
      )
    `;

    // Audit M-2 of PR #1272: the review queue is bounded per tenant.
    const pendingRows = (await tx`
      SELECT count(*)::int AS n FROM awcms_email_provider_events
      WHERE tenant_id = ${callback.tenantId} AND review_status = 'pending'
    `) as { n: number }[];
    let pending = pendingRows[0]?.n ?? 0;

    // `restrictive-only` (K19.3): the hourly cap on automatic suppressions is
    // read once per request, under the lock above, then counted up locally.
    let autoThisHour: number | null = null;

    for (const parsed of events) {
      if (!parsed.ok) {
        result.ignored[parsed.reason] += 1;
        continue;
      }

      const event = parsed.event;
      const reported = parseReportedAt(event.reportedAtRaw, now);

      if (reported.outOfWindow) {
        result.stale += 1;
        continue;
      }

      const normalized = normalizeIdentifierValue("email", event.recipient);
      const recipientHashes = buildEmailRecipientHashes(
        callback.tenantId,
        normalized,
        ring
      );
      // What the ledger row stores: the active key's form, never the legacy one.
      const recipientHash = recipientHashes.primary;
      const providerMessageId =
        event.type === "click" || event.type === "unsubscribe"
          ? null
          : event.providerMessageId;

      const messageId =
        providerMessageId === null
          ? await bindByRecipient(tx, callback, recipientHashes)
          : await bindByProviderMessageId(
              tx,
              callback,
              providerMessageId,
              recipientHashes
            );

      if (messageId === null) {
        result.unmatched += 1;
        continue;
      }

      // Same event under another form of the hash (a rotation in the same day).
      if (
        (event.type === "click" || event.type === "unsubscribe") &&
        (await recipientOnlyEventSeen(
          tx,
          callback,
          event.type,
          recipientHashes,
          reportedDay(reported.value!)
        ))
      ) {
        result.duplicate += 1;
        continue;
      }

      const linkHost = event.type === "click" ? event.linkHost : null;
      const linkHash = event.type === "click" ? event.linkHash : null;
      const bounceClass = event.type === "bounce" ? event.bounceClass : null;
      const statusCode = event.type === "bounce" ? event.statusCode : null;
      const reviewable =
        event.type === "bounce" || event.type === "unsubscribe";
      const reviewStatus = reviewable ? "pending" : "informational";

      if (reviewable && pending >= maxPending) {
        result.quotaExceeded += 1;
        continue;
      }

      const dedupeKey =
        event.type === "click" || event.type === "unsubscribe"
          ? providerEventDedupeKey({
              espAccountId: callback.espAccountId,
              type: event.type,
              recipientHash,
              reportedDay: reportedDay(reported.value!)
            })
          : providerEventDedupeKey({
              espAccountId: callback.espAccountId,
              type: event.type,
              emailMessageId: messageId
            });

      const inserted = (await tx`
        INSERT INTO awcms_email_provider_events
          (tenant_id, subscription_id, esp_account_id, email_message_id,
           event_type, correlation, provider_message_id, recipient_hash,
           recipient_masked, bounce_class, status_code, link_host, link_hash,
           provider_reported_at, dedupe_key, review_status)
        VALUES
          (${callback.tenantId}, ${callback.subscriptionId},
           ${callback.espAccountId}, ${messageId}, ${event.type},
           ${providerMessageId === null ? "recipient_only" : "provider_message_id"},
           ${providerMessageId}, ${recipientHash},
           ${maskIdentifierValue(normalized)}, ${bounceClass}, ${statusCode},
           ${linkHost}, ${linkHash}, ${reported.value}, ${dedupeKey},
           ${reviewStatus})
        ON CONFLICT DO NOTHING
        RETURNING id
      `) as { id: string }[];

      // `ON CONFLICT DO NOTHING` without a target: both the dedupe key and the
      // one-pending-unsubscribe-per-recipient key (sql/379) collapse a repeat.
      if (inserted.length === 0) {
        result.duplicate += 1;
        continue;
      }

      result.recorded += 1;

      let appliedAutomatically = false;

      // A bounce always carries a provider message id (bound above by id AND
      // recipient). An unsubscribe binds by recipient only, so it is automatic
      // only behind its own flag (owner decision 2026-12-01).
      const automaticallyEligible =
        reviewable &&
        policy.mode === "restrictive-only" &&
        (event.type === "bounce" || policy.autoUnsubscribe);

      if (automaticallyEligible) {
        if (autoThisHour === null) {
          const counted = (await tx`
            SELECT count(*)::int AS n FROM awcms_email_provider_events
            WHERE tenant_id = ${callback.tenantId}
              AND review_status = 'confirmed'
              AND reviewed_by IS NULL
              AND reviewed_at > now() - interval '1 hour'
          `) as { n: number }[];

          autoThisHour = counted[0]?.n ?? 0;
        }

        if (autoThisHour >= policy.autoSuppressPerHour) {
          result.autoSuppressDeferred += 1;
        } else {
          const eventId = inserted[0]!.id;
          const applied = await applySuppressionFromEvent(
            tx,
            callback.tenantId,
            null,
            {
              id: eventId,
              event_type: event.type as "bounce" | "unsubscribe",
              recipient_hash: recipientHash,
              recipient_masked: maskIdentifierValue(normalized),
              bounce_class: bounceClass,
              email_message_id: messageId
            },
            policy.softBounceThreshold,
            // The raw address is in hand here, so every form of it is known.
            recipientHashes
          );

          if (applied.outcome !== "applied") {
            result.autoSuppressDeferred += 1;
          } else {
            await tx`
              UPDATE awcms_email_provider_events
              SET review_status = 'confirmed', suppression_id = ${applied.suppression.id}
              WHERE tenant_id = ${callback.tenantId} AND id = ${eventId}
            `;
            await recordAuditEvent(tx, {
              tenantId: callback.tenantId,
              moduleKey: "email",
              action: "email_provider_event.auto_confirmed",
              resourceType: "email_provider_event",
              resourceId: eventId,
              severity: "warning",
              message: `Provider-reported ${event.type} added to the suppression list automatically (restrictive-only mode, unauthenticated report).`,
              attributes: {
                mode: policy.mode,
                eventType: event.type,
                bounceClass,
                espAccountId: callback.espAccountId,
                emailMessageId: messageId,
                suppressionId: applied.suppression.id,
                suppressionCreated: applied.suppression.created,
                cancelledMessages: applied.suppression.cancelledMessages
              }
            });
            autoThisHour += 1;
            result.autoSuppressed += 1;
            appliedAutomatically = true;
          }
        }
      }

      if (reviewable && !appliedAutomatically) pending += 1;
    }

    await directory.touchWebhookSubscription(
      tx,
      callback.tenantId,
      callback.subscriptionId
    );

    return result;
  });
}
