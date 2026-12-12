/**
 * Deployment configuration for `channel_accounts` (Issue #1140, ADR-0148 section 5).
 *
 * Two variables, both off/absent by default:
 *
 * - `CHANNEL_ACCOUNTS_ENABLED=true` turns the module's API on for the
 *   deployment. With it unset every route answers `503 CHANNEL_ACCOUNTS_DISABLED`
 *   after authorization, nothing is written and no credential is read. The
 *   module is also off per tenant until Module Management enables it.
 * - `CHANNEL_SECRETS_ENCRYPTION_KEYS` is the key ring that encrypts every stored
 *   credential: `keyId:base64` pairs separated by commas, the FIRST key writes,
 *   ALL keys read, each exactly 32 random bytes. It lives outside the database
 *   and its backups, has no default and no plaintext fallback (fail closed), and
 *   is NOT needed at boot unless the module is enabled.
 *
 * The variable is spelled out in full in `resolveKeyRing`'s argument (not built
 * dynamically) because the env-coverage scanner finds variables by that
 * spelling; a dynamic lookup would drop it from the inventory.
 */
import {
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRingResult
} from "../../../lib/security/field-encryption";
import { resolveDeclaredBaseUrl } from "../../../lib/http/site-origin";

export { isChannelAccountsEnabled } from "./channel-accounts-constants";

/**
 * The secrets key ring (`CHANNEL_SECRETS_ENCRYPTION_KEYS`). Fail closed:
 * `{ ok: false }` means no credential is written or read.
 */
export function resolveChannelSecretsRing(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "CHANNEL_SECRETS_ENCRYPTION_KEYS",
    { CHANNEL_SECRETS_ENCRYPTION_KEYS: env.CHANNEL_SECRETS_ENCRYPTION_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

/**
 * This deployment's own OAuth callback URI for a provider: always this
 * deployment's origin plus a fixed path, NEVER client-supplied. A client-chosen
 * redirect URI would let an attacker steer the authorization code to a host they
 * control (T1). The provider app is configured to accept exactly this value.
 *
 * Fail closed (#1215 L7): the origin comes from `APP_URL` ONLY. The generic
 * `resolveDeclaredBaseUrl` falls back to a built-in default origin when
 * `APP_URL` is unset, and a redirect URI at a host the operator never declared
 * is exactly what must never be handed to a provider. `null` means "no usable
 * declared origin": the start route refuses and the callback treats the state as
 * invalid. `scripts/validate-env.ts` refuses to boot a deployment that enables
 * the module without it, so `null` is the runtime's second line, not the first.
 */
export function resolveChannelOAuthRedirectUri(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!isDeclaredAppUrl(env.APP_URL, env.APP_ENV)) return null;

  return new URL(
    "/api/v1/channel-accounts/connections/oauth/callback",
    resolveDeclaredBaseUrl(env)
  ).toString();
}

/**
 * `APP_URL` as the OAuth redirect needs it: present, an absolute URL, no
 * embedded credentials, and **`https:` unless `APP_ENV` is exactly
 * `development`** (#1215, a decision taken FAIL-CLOSED): an authorisation code
 * and the `state` travel in the query of this redirect, so a plain-`http:`
 * origin would hand them to the network in clear. Anything that is not
 * `development` (production, `test`, unset, misspelt) requires `https:`: the
 * unknown case takes the safe branch, and a local developer is the only caller
 * who needs `http://localhost`. Shared with `scripts/validate-env.ts` so the
 * validator cannot disagree with the runtime.
 */
export function isDeclaredAppUrl(
  raw: string | undefined,
  appEnv?: string
): boolean {
  const value = raw?.trim();

  if (!value) return false;

  try {
    const url = new URL(value);
    // Exact, after trimming: the same reading as the connector gate
    // (`isExplicitlyNonProduction`), so `Development` is not development here
    // and production there (Issue #1147, audit L2).
    const httpAllowed = appEnv?.trim() === "development";

    return (
      (url.protocol === "https:" ||
        (httpAllowed && url.protocol === "http:")) &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}
