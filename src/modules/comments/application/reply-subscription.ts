/**
 * Reply-notification SUBSCRIPTIONS (ADR-0041, Issue #1663, ADR-0179 slice 3):
 * record an opt-in reply-notify subscription with a MINIMIZED recipient: a KEYED
 * lookup hash (HMAC under `COMMENTS_EMAIL_HASH_KEYS`), an AES-GCM-encrypted
 * address (or the unresolvable sentinel when no key is configured), and an
 * unsubscribe token hash. The plaintext address is never returned, logged, or
 * eventified.
 *
 * This file is deliberately SEPARATE from `reply-notifications.ts` (the domain
 * event publisher): the event publisher is imported by `comment-service.ts` and
 * `comment-moderation.ts`, which cron jobs and the module registry reach, and
 * this file reads the secret hash ring. Only the public subscribe route imports
 * it, so the ring stays web-only (`tests/jobs-env-scoped-reach.test.ts`).
 */
import { createHash, randomBytes } from "node:crypto";

import {
  subscriberEmailHashesFor,
  type SubscriberEmailHashes
} from "../domain/subscriber-email-hash";
import {
  encryptSubscriberEmail,
  resolveSubscriberEncryptionKey,
  UNRESOLVABLE_SUBSCRIBER_REF
} from "../domain/subscriber-crypto";

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export type CreateReplySubscriptionInput = {
  threadId: string;
  /** The comment being subscribed to (null = whole thread). */
  commentId: string | null;
  /** Normalized (lowercased/trimmed) subscriber email — never stored raw. */
  normalizedEmail: string;
};

export type ReplySubscriptionResult = {
  subscriptionId: string;
  /** The raw unsubscribe token (returned ONCE to embed in a confirm/unsubscribe link); only its hash is stored. */
  unsubscribeToken: string;
  resolvable: boolean;
};

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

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

/**
 * Upsert an opt-in reply subscription. Returns the raw unsubscribe token exactly
 * once (for the double-opt-in confirmation link); the DB stores only its hash.
 *
 * Returns `null` when no usable `COMMENTS_EMAIL_HASH_KEYS` ring is configured
 * (fail closed, ADR-0179 section 4.5): nothing is stored, and in particular no
 * unkeyed hash. The caller answers the visitor exactly as it would after a
 * stored subscription, so the answer reveals nothing about the configuration.
 */
export async function createReplySubscription(
  tx: Bun.SQL,
  tenantId: string,
  input: CreateReplySubscriptionInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ReplySubscriptionResult | null> {
  const hashes = subscriberEmailHashesFor(tenantId, input.normalizedEmail, env);

  if (hashes === null) return null;

  await upgradeSubscriptionHash(tx, tenantId, input, hashes);

  const key = resolveSubscriberEncryptionKey(env);
  const encrypted =
    encryptSubscriberEmail(input.normalizedEmail, key) ??
    UNRESOLVABLE_SUBSCRIBER_REF;
  const unsubscribeToken = randomBytes(32).toString("base64url");
  const unsubscribeTokenHash = sha256(unsubscribeToken);

  const rows = (await tx`
    INSERT INTO awcms_comments_reply_subscriptions
      (tenant_id, thread_id, comment_id, subscriber_email_hash,
       subscriber_email_encrypted, unsubscribe_token_hash)
    VALUES (
      ${tenantId}, ${input.threadId}, ${input.commentId}, ${hashes.primary},
      ${encrypted}, ${unsubscribeTokenHash}
    )
    ON CONFLICT (tenant_id, thread_id, coalesce(comment_id, '00000000-0000-0000-0000-000000000000'::uuid), subscriber_email_hash)
    DO UPDATE SET subscriber_email_encrypted = EXCLUDED.subscriber_email_encrypted
    RETURNING id
  `) as { id: string }[];

  return {
    subscriptionId: rows[0]!.id,
    unsubscribeToken,
    resolvable: encrypted !== UNRESOLVABLE_SUBSCRIBER_REF
  };
}
