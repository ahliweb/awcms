/**
 * The cookie that ties an SSO round trip to the browser that started it.
 *
 * `start` (login) and `link` set it with a fresh random value; the callback
 * reads it back, clears it, and only a request whose `state` was stored under
 * that value can be completed (`hashOAuthStateBound`). It is `HttpOnly`,
 * `SameSite=Lax` (the IdP's redirect back is a top-level GET, which Lax sends),
 * lives as long as the request row, and is scoped to the one callback path of
 * the provider, so it is never sent to any other route.
 */
import type { AstroCookies } from "astro";

export const SSO_BROWSER_BINDING_COOKIE_NAME = "awcms_sso_binding";

function callbackPath(providerKey: string): string {
  return `/api/v1/auth/sso/${encodeURIComponent(providerKey)}/callback`;
}

export function setSsoBrowserBindingCookie(
  cookies: AstroCookies,
  providerKey: string,
  binding: string,
  ttlSec: number
): void {
  cookies.set(SSO_BROWSER_BINDING_COOKIE_NAME, binding, {
    httpOnly: true,
    sameSite: "lax",
    path: callbackPath(providerKey),
    maxAge: ttlSec,
    secure: process.env.AUTH_COOKIE_SECURE === "true"
  });
}

/** The binding the callback's browser presents, or `null` when it has none. */
export function readSsoBrowserBindingCookie(
  cookies: AstroCookies
): string | null {
  const value = cookies.get(SSO_BROWSER_BINDING_COOKIE_NAME)?.value;

  return value && value.length > 0 ? value : null;
}

export function clearSsoBrowserBindingCookie(
  cookies: AstroCookies,
  providerKey: string
): void {
  cookies.delete(SSO_BROWSER_BINDING_COOKIE_NAME, {
    path: callbackPath(providerKey)
  });
}
