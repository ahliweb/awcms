/**
 * `TelegramBotSourcePort` adapter (Issue #1674, capability `telegram_bot_source`
 * 1.0.0): `telegram_engagement`'s answer to "is this channel account a customer
 * bot of this tenant?", asked by `crm_leads` before it stores an `inbound_message`
 * intake rule that names the account.
 *
 * A plain read of the module's own endpoint table inside the caller's
 * transaction: the tenant filter is explicit AND the RLS policy applies, so
 * another tenant's bot is invisible twice over. Only customer bots have an
 * endpoint (registration refuses the staff bot), and a revoked endpoint is
 * terminal, so "an endpoint that is not revoked" is the live-bot test. It reads
 * no secret column (no callback hash, no secret reference) and returns one
 * boolean.
 */
import type { TelegramBotSourcePort } from "../../_shared/ports/telegram-bot-source-port";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const telegramBotSourcePortAdapter: TelegramBotSourcePort = {
  async telegramBotExists(
    tx: Bun.SQL,
    input: { tenantId: string; accountId: string }
  ): Promise<boolean> {
    if (!UUID_PATTERN.test(input.accountId)) return false;

    const rows = (await tx`
      SELECT 1 AS present
      FROM awcms_telegram_engagement_endpoints
      WHERE tenant_id = ${input.tenantId} AND account_id = ${input.accountId}
        AND state <> 'revoked'
      LIMIT 1
    `) as { present: number }[];

    return rows.length > 0;
  }
};
