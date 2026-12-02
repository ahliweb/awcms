/**
 * The Telegram channel rights verification pass (Issue #1157, ADR-0152 E3 and
 * TG9): before a channel account may be scheduled, Telegram must say its
 * authorising bot is an administrator of a CHANNEL with the post right. One
 * tenant per call, run by `bun run social-publishing:dispatch` as the same DB
 * role as the dispatcher (the only role that may decrypt the bot token, ADR-0157
 * section 6 and `sql/570`).
 *
 * ## No network inside a transaction
 *
 * Per channel: a short transaction decrypts the borrowed bot token and closes;
 * the two Bot API reads (`getChat`, `getChatMember`) run in none; a second short
 * transaction records the verdict through the `channel_accounts` port, which
 * calls the fixed-body definer function (`awcms_social_report_telegram_channel_check`)
 * and, on a real transition, writes the audit row. The role states a verdict;
 * the database decides every value.
 *
 * ## What it guarantees
 *
 * - A failure to ASK Telegram (an outage, throttling, a lost answer) records
 *   nothing: it is never read as a verdict, so an outage cannot degrade a live
 *   channel. The channel is asked again at the next pass.
 * - One channel's failure (a credential that cannot be read, a database error)
 *   never stops the others: it is counted and logged with a closed code.
 * - Nothing here logs, stores or returns the token or a provider body; the
 *   audit row carries ids and a closed `TG_RIGHTS_<verdict>` code only.
 * - The pass has a wall-clock budget (`telegramVerifyBudgetMs`): channels it
 *   does not reach stay as they are (`deferred`), so an outage cannot delay
 *   the tenant's publish claim for more than the budget plus one call.
 * - Only rows the role may see are asked about: a Telegram channel that is
 *   `pending` or `degraded` whose bot is `connected`, least recently touched
 *   first, bounded per pass.
 */
import type {
  ChannelPublisherVerificationCredentialPort,
  ChannelPublisherVerificationPort
} from "../../_shared/ports/channel-account-port";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import { resolveModuleEnabled } from "../../identity-access/application/auth-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { SOCIAL_DISPATCH_AUDIT_MESSAGES } from "../domain/social-dispatch-vocabulary";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import {
  SOCIAL_PUBLISHING_MODULE_KEY,
  isSocialPublishingTelegramEnabled,
  telegramVerifyBudgetMs
} from "../domain/social-publishing-constants";
import { rightsReasonCode } from "../domain/telegram-channel-rights";
import { verifyChannelRights } from "../infrastructure/telegram-channel-rights";

/** At most this many channels are asked about per tenant per pass. */
export const TELEGRAM_VERIFICATION_BATCH = 20;

export type VerifyTelegramChannelsOptions = {
  verification: ChannelPublisherVerificationPort;
  credentials: ChannelPublisherVerificationCredentialPort;
  /** `ssrfSafeFetch` under a timeout, no redirect: the only network primitive. */
  http: SocialPublishHttp;
  correlationId?: string;
  limit?: number;
  env?: NodeJS.ProcessEnv;
  /** Wall-clock budget of this call in ms; default `telegramVerifyBudgetMs(env)`. */
  budgetMs?: number;
  /** Tests only: the clock the budget is measured on. */
  clock?: () => number;
};

export type VerifyTelegramChannelsResult = {
  /** Channels Telegram answered a verdict for. */
  checked: number;
  connected: number;
  degraded: number;
  /** Telegram could not be asked (nothing recorded). */
  unavailable: number;
  /** No usable credential, or the account was no longer a candidate. */
  skipped: number;
  /** A channel whose check threw (logged with a closed code). */
  errors: number;
  /** Channels the wall-clock budget did not reach: still pending, asked next pass. */
  deferred: number;
};

function zero(): VerifyTelegramChannelsResult {
  return {
    checked: 0,
    connected: 0,
    degraded: 0,
    unavailable: 0,
    skipped: 0,
    errors: 0,
    deferred: 0
  };
}

function inTenantWork<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(sql, tenantId, fn, {
    workClass: "background_sync"
  });
}

/**
 * One channel: decrypt (short transaction), ask Telegram (no transaction),
 * record the verdict (short transaction). Kept apart from the loop so that the
 * loop's `try/catch` wraps NO transaction handle: a failed statement inside
 * one of these transactions aborts that transaction only and the error reaches
 * the caller as a thrown value, which it counts and never swallows into a
 * transaction (`db:transaction-swallow:check`).
 */
async function verifyOneChannel(
  sql: Bun.SQL,
  tenantId: string,
  channel: { accountId: string; externalId: string },
  options: VerifyTelegramChannelsOptions,
  result: VerifyTelegramChannelsResult
): Promise<void> {
  const credential = await inTenantWork(sql, tenantId, (tx) =>
    options.credentials.resolvePublishVerificationCredential(tx, {
      tenantId,
      accountId: channel.accountId
    })
  );

  if (!credential.ok) {
    // A bot with no readable token, an account no longer a candidate: the
    // channel stays as it is. Only the closed reason is logged.
    log("warning", "social_publishing.telegram_verification.skipped", {
      tenantId,
      moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
      reason: credential.reason
    });
    result.skipped += 1;
    return;
  }

  const checked = await verifyChannelRights(
    options.http,
    credential.credential,
    channel.externalId
  );

  if (checked.kind === "unavailable") {
    result.unavailable += 1;
    return;
  }

  const { verdict } = checked;

  await inTenantWork(sql, tenantId, async (tx) => {
    const report = await options.verification.reportChannelRights(tx, {
      tenantId,
      accountId: channel.accountId,
      verdict
    });

    result.checked += 1;

    // One audit row per TRANSITION, never one per check: a channel that
    // keeps failing is asked every minute and must not fill the log.
    if (report !== "CONNECTED" && report !== "DEGRADED") return;

    await recordAuditEvent(tx, {
      tenantId,
      moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
      action:
        report === "CONNECTED"
          ? "social_publishing.telegram_channel.verified"
          : "social_publishing.telegram_channel.verification_failed",
      resourceType: "channel_account",
      resourceId: channel.accountId,
      severity: report === "CONNECTED" ? "info" : "warning",
      message:
        report === "CONNECTED"
          ? SOCIAL_DISPATCH_AUDIT_MESSAGES.CHANNEL_VERIFIED
          : SOCIAL_DISPATCH_AUDIT_MESSAGES.CHANNEL_VERIFICATION_FAILED,
      attributes: {
        accountId: channel.accountId,
        provider: "telegram",
        code: rightsReasonCode(verdict)
      },
      correlationId: options.correlationId
    });

    if (report === "CONNECTED") result.connected += 1;
    else result.degraded += 1;
  });
}

export async function verifyTelegramChannels(
  sql: Bun.SQL,
  tenantId: string,
  options: VerifyTelegramChannelsOptions
): Promise<VerifyTelegramChannelsResult> {
  const env = options.env ?? process.env;
  const result = zero();

  // The connector switch: nothing is read, nothing is asked.
  if (!isSocialPublishingTelegramEnabled(env)) return result;

  // A tenant that switched the module off is not verified for (a failed read
  // throws; it is never read as "enabled").
  const enabled = await inTenantWork(sql, tenantId, (tx) =>
    resolveModuleEnabled(tx, tenantId, SOCIAL_PUBLISHING_MODULE_KEY)
  );

  if (!enabled) return result;

  const due = await inTenantWork(sql, tenantId, (tx) =>
    options.verification.listChannelsDueForVerification(tx, {
      tenantId,
      limit: options.limit ?? TELEGRAM_VERIFICATION_BATCH
    })
  );

  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? telegramVerifyBudgetMs(env));

  // Bound outside the loop so the loop's try/catch names no connection handle.
  const verifyChannel = (channel: { accountId: string; externalId: string }) =>
    verifyOneChannel(sql, tenantId, channel, options, result);

  for (const [index, channel] of due.entries()) {
    // The budget is checked before each channel (the caller also bounds the
    // in-flight request): a Telegram outage must not hold this tenant's, or the
    // next tenant's, publications behind a long serial pass. A channel not
    // reached is simply not verified: it stays as it was (pending is
    // fail-closed) and comes first again at the next pass.
    if (clock() >= deadline) {
      result.deferred += due.length - index;
      break;
    }

    try {
      await verifyChannel(channel);
    } catch {
      // The thrown message is never kept: a database error may quote a value.
      // One channel's failure does not stop the others.
      result.errors += 1;
      log("error", "social_publishing.telegram_verification.failed", {
        tenantId,
        moduleKey: SOCIAL_PUBLISHING_MODULE_KEY
      });
    }
  }

  return result;
}
