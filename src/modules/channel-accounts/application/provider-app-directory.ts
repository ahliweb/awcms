/**
 * Lists, writes and removes the provider app of a tenant (Issue #2358, sql/1410). The
 * public app id is a column; the app secret goes into the vault under the
 * purpose `provider_app_secret` and only its reference is stored here.
 *
 * Nothing in this file reads a secret back. The read is
 * `provider-app-credential.ts`, for the token jobs.
 */
import type {
  ProviderAppProvider,
  WriteProviderAppInput
} from "../domain/provider-app";
import type { SecretStorePort } from "./secret-store";

export type WriteProviderAppResult = {
  id: string;
  replaced: boolean;
  /** Whether a replace pointed the tenant at another app. `false` on a first write. */
  appIdChanged: boolean;
  version: number;
};

type AppRow = { id: string; app_id: string; secret_id: string };

/** What may be shown about a stored app. No secret and no secret reference. */
export type ProviderAppMetadata = {
  provider: ProviderAppProvider;
  appId: string;
  createdAt: string;
  createdByTenantUserId: string;
  updatedAt: string;
  updatedByTenantUserId: string;
  /** For the screen; `null` when the person's profile is gone. */
  updatedByName: string | null;
};

type MetadataRow = {
  provider: ProviderAppProvider;
  app_id: string;
  created_at: Date;
  created_by: string;
  updated_at: Date;
  updated_by: string;
  updated_by_name: string | null;
};

/** The stored apps of a tenant, at most one per provider. */
export async function listProviderApps(
  tx: Bun.SQL,
  tenantId: string
): Promise<ProviderAppMetadata[]> {
  const rows = (await tx`
    SELECT a.provider, a.app_id, a.created_at, a.created_by,
           a.updated_at, a.updated_by, p.display_name AS updated_by_name
    FROM awcms_channel_provider_apps a
    LEFT JOIN awcms_tenant_users u
      ON u.tenant_id = a.tenant_id AND u.id = a.updated_by
    LEFT JOIN awcms_identities i
      ON i.tenant_id = u.tenant_id AND i.id = u.identity_id
    LEFT JOIN awcms_profiles p
      ON p.tenant_id = i.tenant_id AND p.id = i.profile_id
     AND p.deleted_at IS NULL
    WHERE a.tenant_id = ${tenantId}
    ORDER BY a.provider
  `) as MetadataRow[];

  return rows.map((row) => ({
    provider: row.provider,
    appId: row.app_id,
    createdAt: row.created_at.toISOString(),
    createdByTenantUserId: row.created_by,
    updatedAt: row.updated_at.toISOString(),
    updatedByTenantUserId: row.updated_by,
    updatedByName: row.updated_by_name
  }));
}

/**
 * One writer at a time per tenant and provider, so two first writes cannot both
 * store a secret and race for the unique row.
 */
async function lockProviderApp(
  tx: Bun.SQL,
  tenantId: string,
  provider: ProviderAppProvider
): Promise<AppRow | null> {
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(
      ${`channel_provider_app:${tenantId.toLowerCase()}:${provider}`}, 0))
  `;
  const rows = (await tx`
    SELECT id, app_id, secret_id FROM awcms_channel_provider_apps
    WHERE tenant_id = ${tenantId} AND provider = ${provider}
  `) as AppRow[];

  return rows[0] ?? null;
}

export async function writeProviderApp(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actorTenantUserId: string,
  provider: ProviderAppProvider,
  input: WriteProviderAppInput
): Promise<WriteProviderAppResult> {
  const existing = await lockProviderApp(tx, tenantId, provider);

  if (existing) {
    const replaced = await store.replace(tx, {
      tenantId,
      secretId: existing.secret_id,
      purpose: "provider_app_secret",
      plaintext: input.appSecret
    });

    // The foreign key makes this unreachable; failing rolls the request back.
    if (!replaced) throw new Error("provider app has no vault row");

    await tx`
      UPDATE awcms_channel_provider_apps
      SET app_id = ${input.appId}, updated_by = ${actorTenantUserId},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${existing.id}
    `;

    return {
      id: existing.id,
      replaced: true,
      appIdChanged: existing.app_id !== input.appId,
      version: replaced.version
    };
  }

  const stored = await store.put(tx, {
    tenantId,
    purpose: "provider_app_secret",
    plaintext: input.appSecret,
    createdBy: actorTenantUserId
  });
  const rows = (await tx`
    INSERT INTO awcms_channel_provider_apps
      (tenant_id, provider, app_id, secret_id, created_by, updated_by)
    VALUES (${tenantId}, ${provider}, ${input.appId}, ${stored.secretId},
            ${actorTenantUserId}, ${actorTenantUserId})
    RETURNING id
  `) as { id: string }[];

  return {
    id: rows[0]!.id,
    replaced: false,
    appIdChanged: false,
    version: stored.version
  };
}

/** Deletes the row and its ciphertext. `null` when the tenant has no app for the provider. */
export async function removeProviderApp(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  provider: ProviderAppProvider
): Promise<{ id: string } | null> {
  const existing = await lockProviderApp(tx, tenantId, provider);

  if (!existing) return null;

  await tx`
    DELETE FROM awcms_channel_provider_apps
    WHERE tenant_id = ${tenantId} AND id = ${existing.id}
  `;
  await store.remove(tx, tenantId, existing.secret_id);

  return { id: existing.id };
}
