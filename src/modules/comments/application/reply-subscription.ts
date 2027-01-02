/**
 * Reply-notification SUBSCRIPTIONS (ADR-0041, Issue #1663, ADR-0179 slice 3,
 * Issue #2592): ask for one, confirm it and end it.
 *
 * The recipient is MINIMIZED: a KEYED lookup hash (HMAC under
 * `COMMENTS_EMAIL_HASH_KEYS`) and an AES-GCM-encrypted address. The two link
 * tokens are stored only as hashes. The plaintext address and the tokens are
 * never returned, logged or eventified; they go to the caller's mail queue and
 * nowhere else.
 *
 * ## Double opt-in
 *
 * A row starts unconfirmed. Only the link in the confirmation mail confirms it,
 * and that link expires. No code sends a reply notification yet; a sender may
 * mail only a row with `confirmed = true AND ended_at IS NULL`.
 *
 * ## An ended row stays
 *
 * Unsubscribing removes the address and sets `ended_at`. The row stays with its
 * hash, so the public form cannot start mail to the same address for the same
 * thread or comment again. The lifecycle purge by age removes it.
 *
 * ## One waiting confirmation mail per row
 *
 * The row names the queue row of its latest confirmation mail. A renewal cancels
 * the earlier one, and an end cancels the latest one, both by id: no address or
 * key is needed, and mail of other rows stays.
 *
 * ## Every link of an older mail still unsubscribes
 *
 * Asking again after an expired link sends new tokens. The hashes of the earlier
 * unsubscribe tokens are kept, so the link in an older mail still ends the
 * subscription.
 *
 * This file is deliberately SEPARATE from `reply-notifications.ts` (the domain
 * event publisher): the event publisher is imported by `comment-service.ts` and
 * `comment-moderation.ts`, which cron jobs and the module registry reach, and
 * this file reads the secret hash ring. Only the public subscribe, confirm and
 * unsubscribe routes import it, so the ring stays web-only
 * (`tests/jobs-env-scoped-reach.test.ts`).
 */
import { createHash, randomBytes } from "node:crypto";

import { keyedHash } from "../../../lib/security/field-encryption";
import type { DirectAddressMailPort } from "../../_shared/ports/direct-address-mail-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  resolveCommentsEmailHashRing,
  subscriberEmailHashesFor,
  type SubscriberEmailHashes
} from "../domain/subscriber-email-hash";
import {
  encryptSubscriberEmail,
  resolveSubscriberEncryptionKey
} from "../domain/subscriber-crypto";
import {
  CONFIRMATION_TTL_SECONDS,
  confirmationLimitAddress
} from "../domain/subscription-link";
import { endReplySubscriptionRow } from "./reply-subscription-end";

const AUDIT_MODULE_KEY = "comments";
const AUDIT_RESOURCE_TYPE = "comment_reply_subscription";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/**
 * The key of the per-address mail limit. It holds no address, and it is the same
 * for every tenant, so that one mailbox has one budget. `null` without a hash
 * ring: then no mail goes out.
 */
export function confirmationRateLimitKey(
  normalizedEmail: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const ring = resolveCommentsEmailHashRing(env);

  return ring.ok
    ? keyedHash(
        confirmationLimitAddress(normalizedEmail),
        { purpose: "comments.confirmation_rate_limit", tenantId: NIL_UUID },
        ring.keys[0]!
      )
    : null;
}

export type CreateReplySubscriptionInput = {
  threadId: string;
  /** The comment being subscribed to (null = whole thread). */
  commentId: string | null;
  /** Normalized (lowercased/trimmed) subscriber email — never stored raw. */
  normalizedEmail: string;
};

export type ConfirmationMail = {
  toAddress: string;
  confirmToken: string;
  unsubscribeToken: string;
};

/** The mail queue, as a subscription needs it, bound to one transaction. */
export type ConfirmationMailQueue = {
  /** Queues the mail and returns the id of its queue row; `null`: nothing queued. */
  queue: (mail: ConfirmationMail) => Promise<string | null>;
  /** Cancels an earlier confirmation mail, when it still waits. */
  cancel: (mailId: string) => Promise<unknown>;
};

export type ReplySubscriptionResult = {
  subscriptionId: string;
  mailQueued: boolean;
};

/**
 * Upgrade on touch (ADR-0179 section 4.2): when the address is already
 * subscribed under another form of its hash (the unkeyed value of a row written
 * before slice 3, or an older ring key), rewrite that row under the active key
 * so the unique index keeps de-duplicating. One row at most, and only when the
 * active form is not already present, so the rewrite can never collide.
 */
async function upgradeSubscriptionHash(
  tx: Bun.SQL,
  tenantId: string,
  input: CreateReplySubscriptionInput,
  hashes: SubscriberEmailHashes
): Promise<void> {
  // A Bun.SQL array binding arrives as comma-joined text, so the list is one
  // text value; a hash is `keyId:hex` or `sha256:hex` and never holds a comma.
  const others = hashes.all.filter((form) => form !== hashes.primary).join(",");

  await tx`
    UPDATE awcms_comments_reply_subscriptions
    SET subscriber_email_hash = ${hashes.primary}
    WHERE id = (
      SELECT id FROM awcms_comments_reply_subscriptions
      WHERE tenant_id = ${tenantId}
        AND thread_id = ${input.threadId}
        AND coalesce(comment_id, ${NIL_UUID}::uuid) = coalesce(${input.commentId}::uuid, ${NIL_UUID}::uuid)
        AND subscriber_email_hash = ANY(string_to_array(${others}, ','))
        AND NOT EXISTS (
          SELECT 1 FROM awcms_comments_reply_subscriptions
          WHERE tenant_id = ${tenantId}
            AND thread_id = ${input.threadId}
            AND coalesce(comment_id, ${NIL_UUID}::uuid) = coalesce(${input.commentId}::uuid, ${NIL_UUID}::uuid)
            AND subscriber_email_hash = ${hashes.primary}
        )
      ORDER BY created_at
      LIMIT 1
    )
      AND tenant_id = ${tenantId}
  `;
}

type ExistingRow = {
  id: string;
  confirmed: boolean;
  ended: boolean;
  pending: boolean;
  mailId: string | null;
};

/**
 * Asks for a reply subscription: queues the confirmation mail and stores the
 * unconfirmed row. No mail when the row is confirmed, ended, or still waits for
 * a link that has not expired. An expired one gets new tokens.
 *
 * `null` means nothing is stored: no usable hash ring or encryption key (fail
 * closed, ADR-0179 section 4.5), or no mail could be queued for a new row. The
 * caller answers the visitor the same way in every case.
 */
export async function createReplySubscription(
  tx: Bun.SQL,
  tenantId: string,
  input: CreateReplySubscriptionInput,
  mailQueue: ConfirmationMailQueue,
  env: NodeJS.ProcessEnv = process.env
): Promise<ReplySubscriptionResult | null> {
  const hashes = subscriberEmailHashesFor(tenantId, input.normalizedEmail, env);
  const encrypted = encryptSubscriberEmail(
    input.normalizedEmail,
    resolveSubscriberEncryptionKey(env)
  );

  if (hashes === null || encrypted === null) return null;

  // One request at a time for one address on one target: without it, two of
  // them both find no row and both send a mail.
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`comments:reply_subscription:${tenantId}:${input.threadId}:${input.commentId ?? NIL_UUID}:${hashes.primary}`}, 0))
  `;
  await upgradeSubscriptionHash(tx, tenantId, input, hashes);

  const [existing] = (await tx`
    SELECT id, confirmed, ended_at IS NOT NULL AS ended,
           coalesce(confirmation_expires_at > now(), false) AS pending,
           confirmation_mail_id AS "mailId"
    FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId}
      AND thread_id = ${input.threadId}
      AND coalesce(comment_id, ${NIL_UUID}::uuid) = coalesce(${input.commentId}::uuid, ${NIL_UUID}::uuid)
      AND subscriber_email_hash = ${hashes.primary}
    FOR UPDATE
  `) as ExistingRow[];

  if (existing && (existing.confirmed || existing.ended || existing.pending)) {
    return { subscriptionId: existing.id, mailQueued: false };
  }

  const confirmToken = randomBytes(32).toString("base64url");
  const unsubscribeToken = randomBytes(32).toString("base64url");

  // The mail first: a row whose link was never sent cannot be confirmed.
  const mailId = await mailQueue.queue({
    toAddress: input.normalizedEmail,
    confirmToken,
    unsubscribeToken
  });

  if (mailId === null) {
    return existing ? { subscriptionId: existing.id, mailQueued: false } : null;
  }

  // The earlier mail, if it still waits, holds a confirm link that expired.
  if (existing?.mailId) await mailQueue.cancel(existing.mailId);

  const rows = (await tx`
    INSERT INTO awcms_comments_reply_subscriptions
      (tenant_id, thread_id, comment_id, subscriber_email_hash,
       subscriber_email_encrypted, unsubscribe_token_hash,
       confirmation_token_hash, confirmation_expires_at, confirmation_mail_id)
    VALUES (
      ${tenantId}, ${input.threadId}, ${input.commentId}, ${hashes.primary},
      ${encrypted}, ${sha256(unsubscribeToken)}, ${sha256(confirmToken)},
      now() + make_interval(secs => ${CONFIRMATION_TTL_SECONDS}), ${mailId}
    )
    ON CONFLICT (tenant_id, thread_id, coalesce(comment_id, '00000000-0000-0000-0000-000000000000'::uuid), subscriber_email_hash)
    DO UPDATE SET
      previous_unsubscribe_token_hashes = array_append(
        awcms_comments_reply_subscriptions.previous_unsubscribe_token_hashes,
        awcms_comments_reply_subscriptions.unsubscribe_token_hash
      ),
      subscriber_email_encrypted = EXCLUDED.subscriber_email_encrypted,
      unsubscribe_token_hash = EXCLUDED.unsubscribe_token_hash,
      confirmation_token_hash = EXCLUDED.confirmation_token_hash,
      confirmation_expires_at = EXCLUDED.confirmation_expires_at,
      confirmation_mail_id = EXCLUDED.confirmation_mail_id,
      -- The age the unconfirmed purge counts starts with the new link.
      created_at = now()
    RETURNING id
  `) as { id: string }[];

  return { subscriptionId: rows[0]!.id, mailQueued: true };
}

/**
 * Confirms the subscription of a link token. The token works once and only until
 * it expires. `false` for anything else; the route answers both the same way.
 */
export async function confirmReplySubscription(
  tx: Bun.SQL,
  tenantId: string,
  token: string,
  correlationId?: string
): Promise<boolean> {
  const [row] = (await tx`
    UPDATE awcms_comments_reply_subscriptions
    SET confirmed = true, confirmed_at = now(),
        confirmation_token_hash = NULL, confirmation_expires_at = NULL
    WHERE tenant_id = ${tenantId}
      AND confirmation_token_hash = ${sha256(token)}
      AND confirmation_expires_at > now()
      AND confirmed = false
      AND ended_at IS NULL
    RETURNING id
  `) as { id: string }[];

  if (!row) return false;

  await recordAuditEvent(tx, {
    tenantId,
    // Anonymous: the subscriber acted and has no account.
    moduleKey: AUDIT_MODULE_KEY,
    action: "comments.reply_subscription.confirmed",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: row.id,
    severity: "info",
    message: "Reply subscription confirmed by its link.",
    correlationId
  });

  return true;
}

/**
 * The row a link token ends: the current hash first, which the unique index
 * answers, then the hashes of older mails. In that order a renewal that commits
 * in between is still found.
 */
async function lockByUnsubscribeToken(
  tx: Bun.SQL,
  tenantId: string,
  token: string
): Promise<string | null> {
  const hash = sha256(token);
  const [current] = (await tx`
    SELECT id FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId}
      AND unsubscribe_token_hash = ${hash}
      AND ended_at IS NULL
    FOR UPDATE
  `) as { id: string }[];

  if (current) return current.id;

  const [older] = (await tx`
    SELECT id FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId}
      AND ${hash} = ANY(previous_unsubscribe_token_hashes)
      AND ended_at IS NULL
    FOR UPDATE
  `) as { id: string }[];

  return older?.id ?? null;
}

/**
 * Ends the subscription of a link token, current or from an older mail: the
 * address is removed, its waiting confirmation mail is cancelled, and the
 * database records the row for the replay after a restore (ADR-0210,
 * `sql/2100`). The audit event says what became of the mail.
 */
export async function endReplySubscription(
  tx: Bun.SQL,
  tenantId: string,
  token: string,
  mailQueue: Pick<DirectAddressMailPort, "cancelQueuedDirectAddressMail">,
  correlationId?: string
): Promise<boolean> {
  const subscriptionId = await lockByUnsubscribeToken(tx, tenantId, token);

  if (subscriptionId === null) return false;

  const confirmationMail = await endReplySubscriptionRow(
    tx,
    tenantId,
    subscriptionId,
    null,
    mailQueue
  );

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "comments.reply_subscription.ended",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: subscriptionId,
    severity: "info",
    message: "Reply subscription ended by its link.",
    attributes: { confirmationMail },
    correlationId
  });

  return true;
}
