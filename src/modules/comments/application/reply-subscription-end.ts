/**
 * Ends one reply subscription row (Issue #2592), for its unsubscribe link and for
 * the replay after a restore. Reads no address and no key, so the replay script
 * may run it.
 */
import type { DirectAddressMailPort } from "../../_shared/ports/direct-address-mail-port";
import { UNRESOLVABLE_SUBSCRIBER_REF } from "../domain/subscriber-crypto";
import { COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY } from "../domain/subscription-link";

/**
 * What became of the confirmation mail of an ended subscription. `not_waiting`:
 * it was sent, is being sent, or its queue row is gone. `none_recorded`: the row
 * names no mail.
 */
export type ConfirmationMailOutcome =
  "cancelled" | "not_waiting" | "none_recorded";

/**
 * Removes the address, closes every link and cancels the confirmation mail of
 * this row when it still waits. Mail of other rows stays.
 *
 * The caller holds the row lock.
 */
export async function endReplySubscriptionRow(
  tx: Bun.SQL,
  tenantId: string,
  subscriptionId: string,
  /** `null`: now. The replay passes the time of the first end. */
  endedAt: string | null,
  mailQueue: Pick<DirectAddressMailPort, "cancelQueuedDirectAddressMail">
): Promise<ConfirmationMailOutcome> {
  const [row] = (await tx`
    SELECT confirmation_mail_id AS "mailId"
    FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}
  `) as { mailId: string | null }[];

  await tx`
    UPDATE awcms_comments_reply_subscriptions
    SET ended_at = coalesce(${endedAt}::timestamptz, now()), confirmed = false,
        subscriber_email_encrypted = ${UNRESOLVABLE_SUBSCRIBER_REF},
        confirmation_token_hash = NULL, confirmation_expires_at = NULL,
        previous_unsubscribe_token_hashes = '{}', confirmation_mail_id = NULL
    WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}
  `;

  if (!row?.mailId) return "none_recorded";

  const cancelled = await mailQueue.cancelQueuedDirectAddressMail(tx, {
    tenantId,
    templateKey: COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
    messageId: row.mailId
  });

  return cancelled ? "cancelled" : "not_waiting";
}
