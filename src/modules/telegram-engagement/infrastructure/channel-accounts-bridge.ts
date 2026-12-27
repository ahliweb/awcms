/**
 * The ONE place `telegram_engagement` reaches into `channel_accounts` (#1140,
 * ADR-0152 section 3, TG2). A customer bot IS a channel account (provider
 * `telegram`, kind `bot`), its token IS that account's `channel_secret`, and who
 * may see or operate it (assignments, business scope, the administrator bypass)
 * is decided by `channel_accounts`, never re-invented here.
 *
 * `channel_accounts` is a hard dependency of this module (`module.ts`): a bot
 * without the account registry has no identity, no token and no owner.
 *
 * Per-caller visibility (assignments, business scope) is in
 * `channel-accounts-access.ts`, imported by the ROUTES only: the dispatcher's
 * import graph must not reach the request-path access chokepoint.
 *
 * ## What leaves this file
 *
 * Metadata, booleans and, from the three `resolve*` functions only, a decrypted
 * secret held in memory by the caller for ONE provider call (the connector job,
 * the dispatcher and the webhook verification). Nothing here returns a secret
 * reference to a route response, and no route file imports this file's
 * `resolve*` functions directly (`tests/telegram-engagement-boundary.test.ts`).
 */
import { fetchAccountRecord } from "../../channel-accounts/application/account-directory";
import { resolveCapability } from "../../channel-accounts/application/capability-directory";
import {
  defaultSecretStore,
  webhookSecretStore
} from "../../channel-accounts/application/secret-store";
import { isChannelAccountsEnabled } from "../../channel-accounts/domain/channel-accounts-constants";
import { resolveChannelSecretsRing } from "../../channel-accounts/domain/channel-accounts-config";
import type { ChannelCapability } from "../../channel-accounts/domain/provider-matrix";
import {
  TELEGRAM_BOT_KIND,
  TELEGRAM_PROVIDER
} from "../domain/telegram-engagement-constants";

export type BotAccount = {
  id: string;
  externalId: string;
  displayName: string;
  status: string;
  authMode: string;
  businessScope: { type: string; id: string } | null;
  /** Internal reference to the bot token secret. Never leaves the module. */
  tokenSecretId: string | null;
};

export function channelAccountsAvailable(): boolean {
  return isChannelAccountsEnabled() && resolveChannelSecretsRing().ok;
}

/** A live telegram bot account of this tenant, or `null` (unknown, foreign, deleted or another kind: one answer). */
export async function fetchBotAccount(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  options: { lock?: boolean } = {}
): Promise<BotAccount | null> {
  const record = await fetchAccountRecord(tx, tenantId, accountId, options);

  if (
    !record ||
    record.provider !== TELEGRAM_PROVIDER ||
    record.accountKind !== TELEGRAM_BOT_KIND
  ) {
    return null;
  }

  return {
    id: record.id,
    externalId: record.externalId,
    displayName: record.displayName,
    status: record.status,
    authMode: record.authMode,
    businessScope: record.businessScope,
    tokenSecretId: record.secretId
  };
}

export async function storeWebhookSeed(
  tx: Bun.SQL,
  input: { tenantId: string; plaintext: string; createdBy: string | null }
): Promise<string> {
  const ref = await defaultSecretStore.put(tx, {
    tenantId: input.tenantId,
    purpose: "webhook_signing_secret",
    plaintext: input.plaintext,
    createdBy: input.createdBy
  });

  return ref.secretId;
}

/** CONNECTOR AND DISPATCHER ONLY. Throws `SecretStoreError`. */
export async function resolveWebhookSeed(
  tx: Bun.SQL,
  tenantId: string,
  secretId: string
): Promise<string> {
  return defaultSecretStore.resolve(tx, {
    tenantId,
    secretId,
    purpose: "webhook_signing_secret"
  });
}

/**
 * WEBHOOK VERIFICATION ONLY: the web process, which reads a webhook secret
 * through the function of `sql/1085` and no other credential (Issue #2352).
 * Throws `SecretStoreError`.
 */
export async function resolveWebhookSeedForRequest(
  tx: Bun.SQL,
  tenantId: string,
  secretId: string
): Promise<string> {
  return webhookSecretStore.resolve(tx, {
    tenantId,
    secretId,
    purpose: "webhook_signing_secret"
  });
}

/** CONNECTOR AND DISPATCHER ONLY. Throws `SecretStoreError`. */
export async function resolveBotToken(
  tx: Bun.SQL,
  tenantId: string,
  secretId: string
): Promise<string> {
  return defaultSecretStore.resolve(tx, {
    tenantId,
    secretId,
    purpose: "bot_token"
  });
}

export async function removeSecret(
  tx: Bun.SQL,
  tenantId: string,
  secretId: string
): Promise<void> {
  await defaultSecretStore.remove(tx, tenantId, secretId);
}

/** The closed verdicts the dispatcher reports (`sql/436`). */
export type BotHealthVerdict =
  "OK" | "TOKEN_REJECTED" | "BOT_IDENTITY_MISMATCH";

/**
 * The closed answers of `awcms_telegram_engagement_report_bot_health`.
 *
 *   CONNECTED  `OK` moved a `pending`/`degraded` bot to `connected`; for a
 *              `verification`-basis account that is the moment it took the
 *              global claim on its bot id (ADR-0170, the sql/416 index).
 *   LOST       `OK`, but another tenant had already verified the same bot id:
 *              the account stays as it was, the health row says `failing` /
 *              `ACCOUNT_ALREADY_REGISTERED` (what `recordAccountHealth` does).
 *   UNCHANGED  `OK` on a bot that is already `connected` (it holds the claim),
 *              or a failure verdict on a bot that is not `connected`.
 *   DEGRADED   a failure verdict moved a `connected` bot to `degraded`.
 *   INACTIVE   `OK` on a live bot that is `revoked` or `disabled`: health is
 *              recorded, the status is never changed, nothing is claimed.
 *   NOT_A_BOT  no live Telegram bot of the transaction tenant has that id.
 */
export type BotHealthReport =
  "CONNECTED" | "LOST" | "UNCHANGED" | "DEGRADED" | "INACTIVE" | "NOT_A_BOT";

const BOT_HEALTH_REPORTS: ReadonlySet<string> = new Set<BotHealthReport>([
  "CONNECTED",
  "LOST",
  "UNCHANGED",
  "DEGRADED",
  "INACTIVE",
  "NOT_A_BOT"
]);

/**
 * DISPATCHER ONLY. Records a bot's health through the fixed-body SECURITY
 * DEFINER `awcms_telegram_engagement_report_bot_health` (`sql/436`): the dispatch role
 * holds no direct write on the account or its health row, so it reports one
 * closed verdict and the function decides every value (status, reason,
 * timestamps, `version + 1` on a real transition) and, for `OK`, takes the
 * ADR-0170 claim exactly as `recordAccountHealth` does. An answer outside the
 * closed set is a programming error and throws (fail closed).
 */
export async function recordBotHealth(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  verdict: BotHealthVerdict
): Promise<BotHealthReport> {
  const rows = (await tx`
    SELECT awcms_telegram_engagement_report_bot_health(
      ${tenantId}::uuid, ${accountId}::uuid, ${verdict}
    ) AS code
  `) as { code: string | null }[];
  const code = rows[0]?.code ?? null;

  if (code === null || !BOT_HEALTH_REPORTS.has(code)) {
    throw new Error("telegram-engagement: unexpected bot health report");
  }

  return code as BotHealthReport;
}

/** Fail-closed per account (ADR-0148 I2): anything but an explicit allow, including a throw, is a denial. */
export async function botCapabilityAllowed(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  capability: ChannelCapability
): Promise<boolean> {
  // Every caller holds a tenant transaction; the savepoint keeps a failed read
  // a denial instead of an abort of the caller's transaction.
  const trx = tx as Bun.TransactionSQL;

  try {
    const verdict = await trx.savepoint((sp) =>
      resolveCapability(sp, tenantId, accountId, capability)
    );

    return verdict.allowed;
  } catch {
    return false;
  }
}
