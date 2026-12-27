/**
 * How a webhook subscription ENDS (Issues #1143, #2332): revoked, its signing
 * secret deleted and its list of accounts emptied, in one place for every path.
 *
 * It takes the secret store as an argument and imports only its type.
 * `connection-directory.ts` uses this file and is reached by scheduled jobs that
 * hold no `CHANNEL_SECRETS_ENCRYPTION_KEYS`; importing the store itself would
 * put the reader of that key on their path.
 */
import type { SecretStorePort } from "./secret-store";

/** A subscription row its caller holds locked. */
export type EndableSubscription = {
  id: string;
  signing_secret_id: string | null;
};

/**
 * THE way a subscription ends, whatever ended it: revoked, its signing secret
 * HARD-DELETED (the rule of `sql/318`: a revoked credential is not kept
 * recoverable) and its list of accounts emptied. The caller holds the rows
 * locked. A row that was already revoked keeps its `updated_at`.
 */
export async function endSubscriptions(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  rows: readonly EndableSubscription[]
): Promise<void> {
  for (const row of rows) {
    await tx`
      DELETE FROM awcms_channel_webhook_subscription_accounts
      WHERE tenant_id = ${tenantId} AND subscription_id = ${row.id}
    `;
    await tx`
      UPDATE awcms_channel_webhook_subscriptions
      SET status = 'revoked', signing_secret_id = NULL,
          updated_at = CASE WHEN status = 'revoked' THEN updated_at ELSE now() END
      WHERE tenant_id = ${tenantId} AND id = ${row.id}
    `;

    if (row.signing_secret_id) {
      await store.remove(tx, tenantId, row.signing_secret_id);
    }
  }
}

/** {@link revokeAccountsWebhookSubscriptions} for one account. */
export async function revokeAccountWebhookSubscriptions(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountId: string
): Promise<number> {
  return revokeAccountsWebhookSubscriptions(tx, store, tenantId, [accountId]);
}

/**
 * Takes accounts out of every webhook subscription, and ends the subscriptions
 * that then cover nobody: one bound to a single account always, an app-level
 * one (Issue #2332) when its LAST account leaves, so disconnecting one Page
 * does not silence the others. Used by rotation and by every path that ends an
 * account: disconnect, delete, the platform's claim release, and the
 * revocation of a connection. Returns how many subscriptions it ended.
 *
 * The caller holds the accounts locked; the subscriptions are locked next, in
 * id order, BEFORE the list is changed: two accounts of one subscription that
 * end at the same time would otherwise each see the other's row, and nobody
 * would end the subscription.
 */
export async function revokeAccountsWebhookSubscriptions(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountIds: readonly string[]
): Promise<number> {
  if (accountIds.length === 0) return 0;

  const ids = tx.array([...accountIds], "UUID");
  const touched = (await tx`
    SELECT s.id, s.signing_secret_id
    FROM awcms_channel_webhook_subscriptions s
    WHERE s.tenant_id = ${tenantId}
      AND (s.status <> 'revoked' OR s.signing_secret_id IS NOT NULL)
      AND (
        s.account_id = ANY(${ids})
        OR EXISTS (
          SELECT 1 FROM awcms_channel_webhook_subscription_accounts c
          WHERE c.tenant_id = s.tenant_id AND c.subscription_id = s.id
            AND c.account_id = ANY(${ids})
        )
      )
    ORDER BY s.id
    FOR UPDATE OF s
  `) as EndableSubscription[];

  if (touched.length === 0) return 0;

  await tx`
    DELETE FROM awcms_channel_webhook_subscription_accounts
    WHERE tenant_id = ${tenantId} AND account_id = ANY(${ids})
  `;

  const covering = (await tx`
    SELECT DISTINCT subscription_id AS id
    FROM awcms_channel_webhook_subscription_accounts
    WHERE tenant_id = ${tenantId}
      AND subscription_id = ANY(${tx.array(
        touched.map((row) => row.id),
        "UUID"
      )})
  `) as { id: string }[];
  const stillCovering = new Set(covering.map((row) => row.id));
  const ended = touched.filter((row) => !stillCovering.has(row.id));

  await endSubscriptions(tx, store, tenantId, ended);

  return ended.length;
}
