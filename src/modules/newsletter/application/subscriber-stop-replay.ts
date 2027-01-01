/**
 * Repeats an unsubscribe, a suppression or a removal against a restored database
 * (ADR-0210, Issue #2437), inside the caller's transaction. It only stops mail
 * and removes. The list carries no reason, so a repeated suppression names the
 * restore instead. The time is the one of the first stop, so that the retention
 * of the row does not start again.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { removeSubscriber } from "./subscriber-directory";

/** A removal again, through the same steps: a legal hold wins. */
export async function replayNewsletterRemoval(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  subscriberId: string,
  legalHold: LegalHoldGuardPort,
  correlationId: string
): Promise<"stopped" | "already" | "missing" | "held" | "manual"> {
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
      return "held";
    case "ring_unavailable":
      return "manual";
  }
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
