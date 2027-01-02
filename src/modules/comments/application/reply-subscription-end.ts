/**
 * Ends one reply subscription row (Issue #2592), for its unsubscribe link and for
 * the replay after a restore. Reads no hash ring, so the replay script may run
 * it.
 */
import type { DirectAddressMailPort } from "../../_shared/ports/direct-address-mail-port";
import {
  decryptSubscriberEmail,
  resolveSubscriberEncryptionKey,
  UNRESOLVABLE_SUBSCRIBER_REF
} from "../domain/subscriber-crypto";
import { COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY } from "../domain/subscription-link";

/** `null` when the address cannot be read: no key, or another key by now. */
function readableAddress(
  encrypted: string,
  env: NodeJS.ProcessEnv
): string | null {
  const key = resolveSubscriberEncryptionKey(env);

  if (!key || encrypted === UNRESOLVABLE_SUBSCRIBER_REF) return null;

  try {
    return decryptSubscriberEmail(encrypted, key);
  } catch {
    return null;
  }
}

/**
 * Removes the address, closes every link and cancels the confirmation mails
 * that still wait for that address. The queue is searched by address, so this
 * also cancels one that waits for another subscription of the same address;
 * asking again sends a new one. A mail being sent, or already sent, stays.
 *
 * The caller holds the row lock. Returns how many mails were cancelled.
 */
export async function endReplySubscriptionRow(
  tx: Bun.SQL,
  tenantId: string,
  subscriptionId: string,
  /** `null`: now. The replay passes the time of the first end. */
  endedAt: string | null,
  mailQueue: Pick<DirectAddressMailPort, "cancelQueuedDirectAddressMail">,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const [row] = (await tx`
    SELECT subscriber_email_encrypted AS encrypted
    FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}
  `) as { encrypted: string }[];

  if (!row) return 0;

  const address = readableAddress(row.encrypted, env);

  await tx`
    UPDATE awcms_comments_reply_subscriptions
    SET ended_at = coalesce(${endedAt}::timestamptz, now()), confirmed = false,
        subscriber_email_encrypted = ${UNRESOLVABLE_SUBSCRIBER_REF},
        confirmation_token_hash = NULL, confirmation_expires_at = NULL,
        previous_unsubscribe_token_hashes = '{}'
    WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}
  `;

  return address === null
    ? 0
    : mailQueue.cancelQueuedDirectAddressMail(tx, {
        tenantId,
        templateKey: COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
        recipientAddress: address
      });
}
