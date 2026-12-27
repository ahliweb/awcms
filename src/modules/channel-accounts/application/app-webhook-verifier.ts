/**
 * The verifier of app-level webhooks (Issue #2332, ADR-0148 I9): Facebook
 * Pages, Instagram and TikTok, which sign with the secret of the provider app.
 * A receiving module reaches it through a lazy loader and
 * {@link ChannelAppWebhookPort}; the secret never leaves this module.
 *
 * - **The token is compared whatever happens**, against a dummy hash when no
 *   row matches, and the signature is compared even when the header is
 *   malformed, so none of them is a faster answer.
 * - **The stored provider decides the scheme**, and must be the route's.
 * - **TikTok's time is judged after the signature**, both ways: before it, the
 *   time is only a number the caller typed.
 * - **A payload chooses among the listed accounts, never beyond them** (N2).
 * - **Nothing is written on a refusal.** Counting refusals is the route's, as
 *   in `whatsapp_delivery`.
 *
 * Runs as `awcms_app`, which reads the signing secret through
 * `webhookSecretStore` (`sql/1085`). The worker cannot read a `webhook_signing_secret`
 * (`sql/328`) and has no right on the list of accounts (`sql/1006`).
 */
import { createHash } from "node:crypto";

import { constantTimeEquals } from "../../_shared/channel-webhook-token";
import type {
  AppWebhookTokenRefusal,
  ChannelAppWebhookPort,
  VerifiedAppWebhookItem
} from "../../_shared/ports/channel-account-port";
import {
  APP_WEBHOOK_ACCOUNT_KINDS,
  APP_WEBHOOK_TIME_WINDOW_SECONDS,
  computeAppSignature,
  readAppSignature,
  splitAppWebhookBody,
  type AppWebhookProvider
} from "../domain/app-webhook";
import { isChannelAccountsEnabled } from "../domain/channel-accounts-constants";
import {
  SecretStoreError,
  webhookSecretStore,
  type SecretResolver
} from "./secret-store";
import {
  loadSubscription,
  tokenMatches
} from "./webhook-subscription-directory";

/** Meta sends a number; anything short and plain is echoed, nothing else. */
const CHALLENGE = /^[A-Za-z0-9._-]{1,256}$/;

type TokenInput = {
  provider: AppWebhookProvider;
  tenantId: string;
  subscriptionId: string;
  token: string;
};

async function resolveToken(
  tx: Bun.SQL,
  input: TokenInput,
  env: NodeJS.ProcessEnv
): Promise<
  | { ok: false; reason: AppWebhookTokenRefusal }
  | { ok: true; subscriptionId: string; signingSecretId: string }
> {
  const subscription = await loadSubscription(
    tx,
    input.tenantId,
    input.subscriptionId
  );
  const tokenOk = tokenMatches(subscription, input.token);

  if (!isChannelAccountsEnabled(env)) return { ok: false, reason: "DISABLED" };

  if (!tokenOk || !subscription) return { ok: false, reason: "TOKEN_INVALID" };

  if (
    subscription.status !== "active" ||
    subscription.provider !== input.provider ||
    subscription.verification_mode !== "hmac_signature" ||
    !subscription.signing_secret_id
  ) {
    return { ok: false, reason: "SUBSCRIPTION_INACTIVE" };
  }

  return {
    ok: true,
    subscriptionId: subscription.id,
    signingSecretId: subscription.signing_secret_id
  };
}

/**
 * The listed accounts that may receive now, by the provider's id. An account that
 * was registered but never connected has not shown that the tenant controls it,
 * and a disabled one is switched off. A `degraded` one still receives: its token
 * could not be refreshed, which says nothing against what the provider signs,
 * and an acknowledged delivery is never sent again.
 *
 * `FOR KEY SHARE`, in id order, before the subscription is touched: the order in
 * which an account is ended, so neither can deadlock with the other, and an
 * account does not end between this answer and the caller's commit.
 */
async function loadReceivingAccounts(
  tx: Bun.SQL,
  tenantId: string,
  subscriptionId: string,
  provider: AppWebhookProvider
): Promise<Map<string, string>> {
  const rows = (await tx`
    SELECT a.id, a.external_id
    FROM awcms_channel_webhook_subscription_accounts c
    JOIN awcms_channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.account_id
    WHERE c.tenant_id = ${tenantId} AND c.subscription_id = ${subscriptionId}
      AND a.provider = ${provider}
      AND a.account_kind = ${APP_WEBHOOK_ACCOUNT_KINDS[provider]}
      AND a.status IN ('connected', 'degraded') AND a.deleted_at IS NULL
    ORDER BY a.id
    FOR KEY SHARE OF a
  `) as { id: string; external_id: string }[];

  return new Map(rows.map((row) => [row.external_id, row.id]));
}

export function createChannelAppWebhookAdapter(
  options: { store?: SecretResolver; env?: NodeJS.ProcessEnv } = {}
): ChannelAppWebhookPort {
  const store = options.store ?? webhookSecretStore;
  const envOf = () => options.env ?? process.env;

  return {
    async refuseAppWebhookToken(tx, input) {
      const named = await resolveToken(tx, input, envOf());

      return named.ok ? null : named.reason;
    },

    async verifyAppWebhook(tx, input) {
      const named = await resolveToken(tx, input, envOf());

      if (!named.ok) return named;

      let secret: string;

      try {
        secret = await store.resolve(tx, {
          tenantId: input.tenantId,
          secretId: named.signingSecretId,
          purpose: "webhook_signing_secret"
        });
      } catch (error) {
        // tx-swallow-ok: a SecretStoreError is raised before any statement (no
        // key ring) or after a SUCCESSFUL select (not found, does not
        // authenticate), so the transaction is not aborted; any other error, a
        // database one, is rethrown below.
        if (error instanceof SecretStoreError) {
          return { ok: false, reason: "SECRET_UNAVAILABLE" };
        }

        throw error;
      }

      const presented = readAppSignature(input.provider, input.signatureHeader);
      const signatureOk = constantTimeEquals(
        presented.digest,
        computeAppSignature(secret, presented.prefix, input.rawBody)
      );

      if (!presented.wellFormed || !signatureOk) {
        return { ok: false, reason: "SIGNATURE_INVALID" };
      }

      const now = input.now ?? new Date();

      if (
        presented.signedAt !== null &&
        Math.abs(now.getTime() / 1000 - presented.signedAt) >
          APP_WEBHOOK_TIME_WINDOW_SECONDS
      ) {
        return { ok: false, reason: "SIGNATURE_EXPIRED" };
      }

      const parts = splitAppWebhookBody(input.provider, input.rawBody);
      const receiving = await loadReceivingAccounts(
        tx,
        input.tenantId,
        named.subscriptionId,
        input.provider
      );
      const items: VerifiedAppWebhookItem[] = [];

      for (const { externalId, payload } of parts ?? []) {
        const accountId =
          externalId === null ? undefined : receiving.get(externalId);

        if (externalId !== null && accountId !== undefined) {
          items.push({ accountId, externalId, payload });
        }
      }

      // Never WAITS for the row: another delivery that holds it is writing the
      // same "just now" (#2323).
      await tx`
        UPDATE awcms_channel_webhook_subscriptions
        SET last_event_at = now()
        WHERE tenant_id = ${input.tenantId} AND id = (
          SELECT id FROM awcms_channel_webhook_subscriptions
          WHERE tenant_id = ${input.tenantId} AND id = ${named.subscriptionId}
          FOR NO KEY UPDATE SKIP LOCKED
        )
      `;

      return {
        ok: true,
        subscriptionId: named.subscriptionId,
        bodySha256: createHash("sha256").update(input.rawBody).digest("hex"),
        malformed: parts === null,
        items,
        droppedItems: (parts?.length ?? 0) - items.length
      };
    },

    async answerAppWebhookChallenge(tx, input) {
      const named = await resolveToken(tx, input, envOf());
      const verifyOk = constantTimeEquals(
        input.query.get("hub.verify_token") ?? "",
        input.token
      );
      const challenge = input.query.get("hub.challenge") ?? "";

      return named.ok &&
        verifyOk &&
        input.provider !== "tiktok" &&
        input.query.get("hub.mode") === "subscribe" &&
        CHALLENGE.test(challenge)
        ? challenge
        : null;
    }
  };
}

/** The adapter a webhook route's loader hands to the receiving module. */
export const channelAppWebhookAdapter: ChannelAppWebhookPort =
  createChannelAppWebhookAdapter();
