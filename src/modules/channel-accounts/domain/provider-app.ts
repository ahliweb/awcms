/**
 * The tenant's own provider app (Issue #2358, ADR-0205 decision 4, sql/1410):
 * which providers have one, and the closed shape of what is written. Pure.
 *
 * YouTube is absent on purpose: its conversation permission belongs to the app
 * of the deployment.
 */
import { isAppSecretShape, type AppWebhookProvider } from "./app-webhook";
import type { Validated } from "./channel-accounts-validation";

export const PROVIDER_APP_PROVIDERS = [
  "facebook",
  "instagram",
  "tiktok"
] as const satisfies readonly AppWebhookProvider[];

export type ProviderAppProvider = (typeof PROVIDER_APP_PROVIDERS)[number];

export function isProviderAppProvider(
  value: unknown
): value is ProviderAppProvider {
  return (PROVIDER_APP_PROVIDERS as readonly unknown[]).includes(value);
}

export type WriteProviderAppInput = { appId: string; appSecret: string };

/** Meta app ids are decimal; a TikTok client key is alphanumeric. */
const APP_ID: Record<ProviderAppProvider, RegExp> = {
  facebook: /^[0-9]{1,32}$/,
  instagram: /^[0-9]{1,32}$/,
  tiktok: /^[A-Za-z0-9]{1,64}$/
};

/**
 * Rejects unknown keys. No error text ever echoes a value: the second field is
 * a credential.
 */
export function validateWriteProviderApp(
  provider: ProviderAppProvider,
  raw: unknown
): Validated<WriteProviderAppInput> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "A JSON object is required." }]
    };
  }

  const body = raw as Record<string, unknown>;
  const errors = Object.keys(body)
    .filter((key) => key !== "appId" && key !== "appSecret")
    .map((field) => ({ field, message: "Unknown field." }));
  const { appId, appSecret } = body;

  if (typeof appId !== "string" || !APP_ID[provider].test(appId)) {
    errors.push({
      field: "appId",
      message: "appId is not a valid app id of this provider."
    });
  }

  if (typeof appSecret !== "string" || !isAppSecretShape(provider, appSecret)) {
    errors.push({
      field: "appSecret",
      message: "appSecret is not a valid app secret of this provider."
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: { appId: appId as string, appSecret: appSecret as string }
      };
}
