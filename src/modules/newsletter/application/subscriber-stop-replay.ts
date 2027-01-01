/**
 * Repeats an unsubscribe, a suppression or a removal against a restored database
 * (ADR-0210, Issue #2437), inside the caller's transaction. It only stops mail
 * and removes. The list carries no reason, so a repeated suppression names the
 * restore instead. The time is the one of the first stop, so that the retention
 * of the row does not start again.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { cancelQueuedDirectAddressEmail } from "../../email/application/direct-address-notification";
import { NEWSLETTER_CONFIRMATION_TEMPLATE_KEY } from "../domain/newsletter-mail";
import { removeSubscriber } from "./subscriber-directory";

/**
 * A removal again, through the same steps. A legal hold forbids the deletion,
 * not the stop: a `pending` or `active` row is unsubscribed all the same.
 */
export async function replayNewsletterRemoval(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  subscriberId: string,
  legalHold: LegalHoldGuardPort,
  correlationId: string,
  removedAt: string
): Promise<
  "stopped" | "already" | "missing" | "held" | "held_withdrawn" | "manual"
> {
  const { outcome } = await removeSubscriber(
    tx,
    tenantId,
    actorTenantUserId,
    subscriberId,
    legalHold,
    correlationId
  );

  switch (outcome) {
    case "removed":
      return "stopped";
    case "not_found":
      return "missing";
    case "already_removed":
      return "already";
    case "held":
      return (await unsubscribeHeld(tx, tenantId, subscriberId, removedAt))
        ? "held_withdrawn"
        : "held";
    case "ring_unavailable":
      return "manual";
  }
}

/** True when a row that could still get mail was unsubscribed. */
async function unsubscribeHeld(
  tx: Bun.SQL,
  tenantId: string,
  subscriberId: string,
  stoppedAt: string
): Promise<boolean> {
  const [row] = (await tx`
    SELECT status, email_normalized FROM awcms_newsletter_subscribers
    WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
    FOR UPDATE
  `) as { status: string; email_normalized: string }[];

  if (row?.status !== "pending" && row?.status !== "active") return false;

  await replayNewsletterStop(
    tx,
    tenantId,
    "newsletter_unsubscribed",
    subscriberId,
    stoppedAt
  );
  await cancelQueuedDirectAddressEmail(
    tx,
    tenantId,
    NEWSLETTER_CONFIRMATION_TEMPLATE_KEY,
    row.email_normalized
  );

  return true;
}

export async function replayNewsletterStop(
  tx: Bun.SQL,
  tenantId: string,
  kind: "newsletter_unsubscribed" | "newsletter_suppressed",
  subscriberId: string,
  stoppedAt: string
): Promise<"stopped" | "already" | "missing"> {
  const [row] = (await tx`
    SELECT status FROM awcms_newsletter_subscribers
    WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
    FOR UPDATE
  `) as { status: string }[];

  // Subscribed after the backup: the restored database has no address to mail.
  if (!row) return "missing";

  // A suppression is the stronger stop: nothing replaces it.
  if (row.status === "suppressed") return "already";

  if (kind === "newsletter_suppressed") {
    await tx`
      UPDATE awcms_newsletter_subscribers
      SET status = 'suppressed', suppressed_at = ${stoppedAt}::timestamptz,
          suppression_reason = 'repeated after a restore',
          confirmation_token_hash = NULL, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
    `;
    return "stopped";
  }

  if (row.status === "unsubscribed") return "already";

  await tx`
    UPDATE awcms_newsletter_subscribers
    SET status = 'unsubscribed',
        unsubscribed_at = ${stoppedAt}::timestamptz,
        confirmation_token_hash = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
  `;

  return "stopped";
}
