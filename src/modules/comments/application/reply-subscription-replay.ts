/**
 * Repeats the end of a reply subscription against a restored database
 * (ADR-0210, Issue #2592), inside the caller's transaction. It only stops mail
 * and removes the address. The list names the row by its id, so this reads no
 * hash ring and may run from a job.
 */
import type { DirectAddressMailPort } from "../../_shared/ports/direct-address-mail-port";
import { endReplySubscriptionRow } from "./reply-subscription-end";

export async function replayReplySubscriptionEnd(
  tx: Bun.SQL,
  tenantId: string,
  subscriptionId: string,
  endedAt: string,
  mailQueue: Pick<DirectAddressMailPort, "cancelQueuedDirectAddressMail">,
  env: NodeJS.ProcessEnv = process.env
): Promise<"stopped" | "already" | "missing"> {
  const [row] = (await tx`
    SELECT ended_at IS NOT NULL AS ended
    FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}
    FOR UPDATE
  `) as { ended: boolean }[];

  if (!row) return "missing";
  if (row.ended) return "already";

  // The time of the first end: the age the purge counts does not change.
  await endReplySubscriptionRow(
    tx,
    tenantId,
    subscriptionId,
    endedAt,
    mailQueue,
    env
  );

  return "stopped";
}
