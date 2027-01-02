/**
 * Repeats the withdrawal of one Telegram purpose against a restored database
 * (ADR-0210, Issue #2437), inside the caller's transaction: an `opt_out` is
 * appended to the consent ledger and the waiting messages of that purpose are
 * cancelled. It never records an opt-in. `support` is only withdrawn by a stop,
 * a block or an end, so a `started` contact is also set to `stopped`.
 */
import type { Purpose } from "../domain/telegram-engagement-constants";
import {
  fetchContact,
  latestConsent,
  recordConsent
} from "./contact-directory";

export async function replayTelegramConsentWithdrawal(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  contactId: string,
  purpose: Purpose,
  options: { correlationId: string; withdrawnAt: Date }
): Promise<"stopped" | "already" | "missing"> {
  // The row lock every consent writer takes, so the evidence order holds.
  const contact = await fetchContact(tx, tenantId, contactId, { lock: true });

  if (!contact) return "missing";

  const latest = await latestConsent(tx, tenantId, contactId, purpose);

  // Only an opt-out in force is "already". With no fact at all (a declined
  // prompt, or an opt-in and opt-out both after the backup) nothing can be sent,
  // but the opt-out is still owed: its event and the consent hold are what keep
  // a CRM follow-up stopped.
  if (latest?.action === "opt_out") return "already";

  await recordConsent(tx, tenantId, {
    accountId: contact.account_id,
    contactId,
    purpose,
    action: "opt_out",
    method: "operator_withdrawal",
    noticeVersion: null,
    updateId: null,
    occurredAt: options.withdrawnAt,
    recordedBy: actorTenantUserId,
    correlationId: options.correlationId
  });
  await tx`
    UPDATE awcms_telegram_engagement_messages
    SET status = 'cancelled', failure_code = 'CONSENT_WITHDRAWN',
        text_ciphertext = NULL, finalized_at = now(), updated_at = now()
    WHERE tenant_id = ${tenantId} AND contact_id = ${contactId}
      AND purpose = ${purpose} AND status = 'queued'
  `;

  if (purpose === "support" && contact.state === "started") {
    await tx`
      UPDATE awcms_telegram_engagement_contacts
      SET state = 'stopped', stopped_at = ${options.withdrawnAt},
          version = version + 1, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${contactId}
    `;
  }

  return "stopped";
}
