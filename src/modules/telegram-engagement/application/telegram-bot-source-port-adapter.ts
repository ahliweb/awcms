/**
 * `TelegramBotSourcePort` adapter (Issue #1674, capability `telegram_bot_source`
 * 1.0.0): `telegram_engagement`'s answer to "is this channel account a live
 * customer bot of this tenant?", asked by `crm_leads` before it stores an
 * `inbound_message` intake rule that names the account.
 *
 * A plain read inside the caller's transaction: the tenant filter is explicit AND
 * the RLS policies apply, so another tenant's bot is invisible twice over. "Live"
 * is both halves of the bot: its webhook endpoint is `active` (a `pending` or
 * `failed` endpoint receives nothing and a `revoked` one is terminal; the same
 * state the outbound queue requires) AND its channel account is a Telegram bot
 * that is neither deleted, disabled nor revoked. Only customer bots have an
 * endpoint (registration refuses the staff bot). It reads no secret column (no
 * callback hash, no secret reference) and returns one boolean.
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
      FROM awcms_telegram_engagement_endpoints e
      JOIN awcms_channel_accounts a
        ON a.tenant_id = e.tenant_id AND a.id = e.account_id
      WHERE e.tenant_id = ${input.tenantId} AND e.account_id = ${input.accountId}
        AND e.state = 'active'
        AND a.provider = 'telegram' AND a.account_kind = 'bot'
        AND a.deleted_at IS NULL
        AND a.status NOT IN ('deleted', 'disabled', 'revoked')
      LIMIT 1
    `) as { present: number }[];

    return rows.length > 0;
  }
};
