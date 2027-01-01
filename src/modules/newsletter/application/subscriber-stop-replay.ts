/**
 * Repeats an unsubscribe or a suppression against a restored database (ADR-0210,
 * Issue #2437), inside the caller's transaction. It only stops mail. The list
 * carries no reason, so a repeated suppression names the restore instead.
 */
export async function replayNewsletterStop(
  tx: Bun.SQL,
  tenantId: string,
  kind: "newsletter_unsubscribed" | "newsletter_suppressed",
  subscriberId: string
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
      SET status = 'suppressed', suppressed_at = now(),
          suppression_reason = 'repeated after a restore',
          confirmation_token_hash = NULL, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
    `;
    return "stopped";
  }

  if (row.status === "unsubscribed") return "already";

  await tx`
    UPDATE awcms_newsletter_subscribers
    SET status = 'unsubscribed', unsubscribed_at = now(),
        confirmation_token_hash = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${subscriberId}
  `;

  return "stopped";
}
