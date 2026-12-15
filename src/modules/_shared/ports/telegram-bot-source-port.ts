/**
 * `TelegramBotSourcePort` (Issue #1674) — the capability `telegram_engagement`
 * PROVIDES (`telegram_bot_source`) and `crm_leads` consumes: "is this channel
 * account a customer Telegram bot of this tenant?"
 *
 * `crm_leads` keeps an `inbound_message` intake rule per Telegram channel
 * account (`awcms_crm_lead_intake_rules`) and the rule's `source_ref` is a bare
 * uuid with no foreign key, because the two modules are separate and only meet
 * through events and ports (ADR-0153 L12). A rule that names an account of
 * another tenant, or one that is not a customer bot, would stay inert today, but
 * it is an attacker-controlled reference that a later change could start
 * trusting; the writer therefore refuses it up front through this port instead
 * of importing `telegram_engagement` (the same shape as `WebsiteSourcePort`).
 *
 * Same neutral-ground rule as every other port here: this file imports NOTHING
 * from any module. The adapter
 * (`telegram-engagement/application/telegram-bot-source-port-adapter.ts`) answers
 * from the module's own table, under the caller's tenant context (RLS), and the
 * route of the consumer composes it.
 */
export type TelegramBotSourcePort = {
  /**
   * `true` only when `accountId` is a channel account of `tenantId` registered as
   * a customer Telegram bot that is neither deleted, disabled nor revoked and
   * whose webhook endpoint is `active`. An unknown id, another tenant's id, a
   * staff bot, a pending, failed or revoked bot, a deleted or disabled account
   * and a malformed id all answer `false`, indistinguishably. `tx` must already be scoped to
   * `tenantId`. A database error throws: it is never read as "exists".
   */
  telegramBotExists(
    tx: Bun.SQL,
    input: { tenantId: string; accountId: string }
  ): Promise<boolean>;
};
