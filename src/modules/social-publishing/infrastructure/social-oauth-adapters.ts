/**
 * Which provider authorisation adapters the WEB process registers with
 * `channel_accounts` (Issue #1147, owner decision of 2026-12-10: Instagram API
 * with Instagram Login, no Facebook Page, no Facebook Login).
 *
 * `channel_accounts` owns the OAuth state, the redirect URI and the secret
 * handling; the one provider-specific piece it cannot know is how a provider
 * spells its authorisation URL (`ChannelOAuthAdapter`). This file is the
 * connector's side of that seam, installed ONCE by the web composition root
 * (`src/middleware.ts`), the same place the other process-wide seams are
 * installed. Neither module imports the other's `infrastructure/`: the registry
 * is `channel_accounts`'s own application port, and this file only calls it.
 *
 * ## The same gate as the token job, and no weaker
 *
 * An adapter is registered only when ALL of these hold, the same conditions the
 * token exchange (`composeTokenExchangers`) applies before it will turn the
 * resulting code into a token:
 *
 *   - `SOCIAL_PUBLISHING_ENABLED` is exactly `true`;
 *   - `SOCIAL_TOKEN_INSTAGRAM_ENABLED` is exactly `true`;
 *   - the deployment is EXPLICITLY non-production (`APP_ENV` exactly
 *     `development` or `test`; unset or anything else counts as production, the
 *     ADR-0174 Q10 gate: Meta app review and business verification come first);
 *   - `SOCIAL_INSTAGRAM_APP_ID` is a numeric Instagram App ID (public).
 *
 * Otherwise nothing is registered and `POST connections/oauth/start` answers
 * `422 PROVIDER_ADAPTER_UNAVAILABLE`, exactly as before this slice. Starting a
 * flow whose hand-off no job would ever exchange would only leave authorisation
 * codes lying in the secret store until the unclaimed sweep.
 *
 * This file reads the PUBLIC app id only. The app secret
 * (`SOCIAL_META_APP_SECRET_INSTAGRAM`) is read by the token job's composition
 * (`social-token-exchangers.ts`) and by nothing in the web process.
 */
import {
  registerChannelOAuthAdapter,
  type ChannelOAuthAdapter
} from "../../channel-accounts/application/oauth-adapter-registry";
import {
  isExplicitlyNonProduction,
  isSocialPublishingEnabled
} from "../domain/social-publishing-constants";
import { createInstagramOAuthAdapter } from "./instagram-oauth";
import { isSocialTokenInstagramEnabled } from "./instagram-token-exchange";

export type ComposedOAuthAdapters = {
  adapters: ChannelOAuthAdapter[];
  /** Closed reasons a switched-on connector was NOT composed (logged by the caller). */
  refused: string[];
};

export function composeChannelOAuthAdapters(
  env: NodeJS.ProcessEnv = process.env
): ComposedOAuthAdapters {
  const composed: ComposedOAuthAdapters = { adapters: [], refused: [] };

  if (!isSocialTokenInstagramEnabled(env)) return composed;

  const appId = env.SOCIAL_INSTAGRAM_APP_ID?.trim() ?? "";

  if (!isSocialPublishingEnabled(env)) {
    composed.refused.push(
      "instagram: SOCIAL_PUBLISHING_ENABLED is not true; no authorisation can be started"
    );
  } else if (!isExplicitlyNonProduction(env)) {
    composed.refused.push(
      "instagram: not production-ready (ADR-0174 Q10: Meta app review and business verification come first); refused unless APP_ENV is explicitly development or test"
    );
  } else if (!/^[0-9]{1,32}$/.test(appId)) {
    composed.refused.push(
      "instagram: SOCIAL_INSTAGRAM_APP_ID (numeric) is required"
    );
  } else {
    composed.adapters.push(createInstagramOAuthAdapter(appId));
  }

  return composed;
}

/**
 * Called once by the web composition root. Returns the refusals so the caller
 * can log them; a refusal never throws (the web process must still boot, the
 * connector simply stays unavailable, fail closed).
 */
export function installSocialChannelOAuthAdaptersFromEnv(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const composed = composeChannelOAuthAdapters(env);

  for (const adapter of composed.adapters) {
    registerChannelOAuthAdapter(adapter);
  }

  return composed.refused;
}
