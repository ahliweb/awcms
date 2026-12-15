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
 *   - `SOCIAL_INSTAGRAM_APP_ID` is a numeric Instagram App ID (public);
 *   - NO token-minting authority is present in this process's environment (any
 *     `SOCIAL_META_APP_SECRET...` name or the token job's login, matched by
 *     NAME through `mintingAuthorityNamesIn`, the rule the publish dispatcher
 *     applies to itself before it starts). This is what makes "the web process
 *     holds no app secret" a property of the code and not only of where an
 *     operator put a variable (audit M2 of PR #1952). The refusal names the
 *     variables, never a value.
 *
 * Otherwise nothing is registered and `POST connections/oauth/start` answers
 * `422 PROVIDER_ADAPTER_UNAVAILABLE`, exactly as before this slice. Starting a
 * flow whose hand-off no job would ever exchange would only leave authorisation
 * codes lying in the secret store until the unclaimed sweep.
 *
 * This file reads the PUBLIC app id only, and its import closure holds no
 * token-minting code: the switch it reads lives in the domain constants, not
 * in `instagram-token-exchange.ts` (a test pins the closure). The app secret
 * is read by the token job's composition (`social-token-exchangers.ts`) and by
 * nothing in the web process.
 *
 * ## Two processes, two evaluations
 *
 * The web gate here and the token job's gate (`composeTokenExchangers`) are
 * evaluated in two different processes, which can hold different `APP_ENV`
 * values. If the web side accepts and the job refuses, a person is sent to
 * Instagram and the code the callback stores is never exchanged: the
 * stale-pending sweep expires it. Fail-closed: no token is minted.
 */
import { mintingAuthorityNamesIn } from "../../../lib/security/minting-authority-placement";
import {
  registerChannelOAuthAdapter,
  type ChannelOAuthAdapter
} from "../../channel-accounts/application/oauth-adapter-registry";
import {
  isExplicitlyNonProduction,
  isSocialPublishingEnabled,
  isSocialTokenInstagramEnabled
} from "../domain/social-publishing-constants";
import { createInstagramOAuthAdapter } from "./instagram-oauth";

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
  const minting = mintingAuthorityNamesIn(env);

  if (minting.length > 0) {
    composed.refused.push(
      `instagram: token-minting authority is present in the web environment (${minting.join(", ")}); remove it (ADR-0174 Q5), the authorisation start is not offered`
    );
  } else if (!isSocialPublishingEnabled(env)) {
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
