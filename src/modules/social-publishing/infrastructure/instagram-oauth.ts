/**
 * The authorisation URL of the Instagram Login flow (Issue #1147): the one
 * pure, provider-specific function `channel_accounts` asks of a connector
 * (`ChannelOAuthAdapter`). It is registered by the web composition root
 * (`social-oauth-adapters.ts`, installed from `src/middleware.ts`) only while
 * the Instagram connector is switched on AND the deployment is explicitly
 * non-production (the ADR-0174 Q10 gate); otherwise `POST
 * connections/oauth/start` still answers `422 PROVIDER_ADAPTER_UNAVAILABLE`.
 *
 * Verified against developers.facebook.com on 2026-12-10: the authorisation
 * window is `https://www.instagram.com/oauth/authorize` with `client_id`,
 * `redirect_uri`, `response_type=code`, `scope` (comma separated), `state`.
 * The documentation lists NO PKCE parameter (no `code_challenge`, no
 * `code_verifier`; the code exchange is authenticated by the app secret), so
 * `supportsPkce` is `false` and no verifier is ever created or stored. The
 * `state` is the CSRF defence, and `channel_accounts` makes it single-use,
 * hashed, tenant- and person-bound and 10 minutes long. `enable_fb_login` and
 * `force_reauth` are optional and are left at the provider's defaults.
 *
 * Scopes are PINNED to publishing (owner decision 2026-12-10, this slice):
 * `instagram_business_basic` and `instagram_business_content_publish`, both
 * required, nothing else permitted. The comments and messages scopes are later
 * slices, each behind its own decision.
 */
import type { ChannelOAuthAdapter } from "../../channel-accounts/application/oauth-adapter-registry";
import { INSTAGRAM_AUTHORIZE_URL } from "./instagram-graph";

/** The only scopes this slice may request, in the provider's spelling. */
export const INSTAGRAM_OAUTH_SCOPES: readonly string[] = [
  "instagram_business_basic",
  "instagram_business_content_publish"
];

export function createInstagramOAuthAdapter(
  /** The Instagram App ID (numeric), public; the secret is never needed here. */
  appId: string
): ChannelOAuthAdapter {
  if (!/^[0-9]{1,32}$/.test(appId)) {
    throw new Error("The Instagram App ID is numeric.");
  }

  return {
    provider: "instagram",
    supportsPkce: false,
    permittedScopes: INSTAGRAM_OAUTH_SCOPES,
    requiredScopes: INSTAGRAM_OAUTH_SCOPES,
    buildAuthorizationUrl({ state, redirectUri, scopes }) {
      const url = new URL(INSTAGRAM_AUTHORIZE_URL);

      url.searchParams.set("client_id", appId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", scopes.join(","));
      url.searchParams.set("state", state);

      return url.toString();
    }
  };
}
