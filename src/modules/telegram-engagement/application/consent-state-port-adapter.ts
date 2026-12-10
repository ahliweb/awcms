/**
 * `ConsentStatePort` adapter (capability `consent_state` 1.0.0): the current
 * opt-out state of a Telegram contact, read from the consent LEDGER through the
 * narrow definer function of `sql/972`, never from the event log (audit of
 * #1904, MEDIUM-A). See `_shared/ports/consent-state-port.ts`.
 */
import type { ConsentStatePort } from "../../_shared/ports/consent-state-port";

export function createTelegramConsentStatePortAdapter(): ConsentStatePort {
  return {
    async hasActiveOptOut(tx, tenantId, channelAccountId, contactRef) {
      const rows = (await tx`
        SELECT awcms_telegram_engagement_contact_opted_out(
          ${tenantId}::uuid, ${channelAccountId}::uuid, ${contactRef}::text) AS opted_out
      `) as { opted_out: boolean }[];

      return rows[0]?.opted_out === true;
    }
  };
}
