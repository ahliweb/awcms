/**
 * The ONE read of a tenant's provider app secret (Issue #2358, owner decision
 * of 2026-12-31): for the token jobs, which log in as `awcms_social_token`.
 * sql/1410 lets that role see the secret only through the row that references
 * it, and no web login can select a ciphertext (sql/1340).
 *
 * No route or screen imports this file (`tests/channel-provider-app.test.ts`).
 * No job calls it yet: the connector of each provider does, when it is admitted.
 */
import type { ProviderAppProvider } from "../domain/provider-app";
import type { SecretResolver } from "./secret-store";

export type ProviderAppCredential = { appId: string; appSecret: string };

/**
 * `null` when the tenant has stored no app for the provider. A secret that
 * cannot be opened throws a `SecretStoreError`: there is no fallback to the app
 * of the deployment.
 */
export async function resolveProviderApp(
  tx: Bun.SQL,
  store: SecretResolver,
  tenantId: string,
  provider: ProviderAppProvider
): Promise<ProviderAppCredential | null> {
  const rows = (await tx`
    SELECT app_id, secret_id FROM awcms_channel_provider_apps
    WHERE tenant_id = ${tenantId} AND provider = ${provider}
  `) as { app_id: string; secret_id: string }[];
  const row = rows[0];

  if (!row) return null;

  return {
    appId: row.app_id,
    appSecret: await store.resolve(tx, {
      tenantId,
      secretId: row.secret_id,
      purpose: "provider_app_secret"
    })
  };
}
