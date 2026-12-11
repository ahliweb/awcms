/**
 * Which token exchangers `social-publishing:token-exchange` is composed with
 * (ADR-0174 slice S2). Every connector is OFF unless its own switch is on, and
 * the Facebook one is additionally refused on a production deployment until
 * Meta app review and business verification are done and the
 * needs-verification items of ADR-0174 are confirmed (owner decision Q10: a
 * HARD gate; `config:validate` refuses the same switch).
 *
 * Every exchanger declares `failureCodes`, the closed vocabulary of failure
 * codes it may ever return (Issue #1825, audit L-d of PR #1824): a connector
 * that declares none, a malformed one, or one of the job's own reserved codes
 * is refused here, and the job audits no code outside the declared set
 * (`EXCHANGE_CODE_UNDECLARED`).
 *
 * The app secret (`SOCIAL_META_APP_SECRET`) is read HERE ONLY, in the token
 * job's import closure (owner decision Q5 (a)): `scripts/jobs-env-allowlist.ts`
 * scopes it to that job, `config:validate` refuses it in the web
 * application's environment, and the publish dispatcher refuses to start with
 * it in its environment.
 */
import {
  exchangeFailureCodesProblem,
  type ChannelTokenExchanger
} from "../../channel-accounts/domain/channel-token-exchange";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import { isExplicitlyNonProduction } from "../domain/social-publishing-constants";
import { createFacebookTokenExchanger } from "./facebook-token-exchange";
import {
  createInstagramTokenExchanger,
  isSocialTokenInstagramEnabled
} from "./instagram-token-exchange";

export function isSocialTokenFacebookExchangeEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED === "true";
}

/**
 * Security audit L5 of PR #1638: the Q10 gate fails closed. Only an
 * EXPLICIT non-production `APP_ENV` (`development` or `test`) lets a connector
 * be composed; unset, blank or any other value counts as production. The one
 * definition lives in the domain constants (the Instagram publish switch reads
 * it too) and is re-exported here for the callers that always imported it from
 * this file.
 */
export { isExplicitlyNonProduction, isSocialTokenInstagramEnabled };

export type ComposedExchangers = {
  exchangers: ChannelTokenExchanger[];
  /** Closed reasons a switched-on connector was NOT composed (logged by the job, which then exits non-zero). */
  refused: string[];
};

export function composeTokenExchangers(
  http: SocialPublishHttp,
  env: NodeJS.ProcessEnv = process.env,
  /** Tests only: another Facebook connector, to prove a bad vocabulary is refused. */
  createFacebook: typeof createFacebookTokenExchanger = createFacebookTokenExchanger,
  /** Tests only: another Instagram connector, to prove a bad vocabulary is refused. */
  createInstagram: typeof createInstagramTokenExchanger = createInstagramTokenExchanger
): ComposedExchangers {
  const composed: ComposedExchangers = { exchangers: [], refused: [] };

  if (isSocialTokenFacebookExchangeEnabled(env)) {
    const appId = env.SOCIAL_META_APP_ID?.trim() ?? "";
    const appSecret = env.SOCIAL_META_APP_SECRET?.trim() ?? "";

    if (!isExplicitlyNonProduction(env)) {
      composed.refused.push(
        "facebook: not production-ready (ADR-0174 Q10: Meta app review and business verification, and the needs-verification items, come first); refused unless APP_ENV is explicitly development or test"
      );
    } else if (!/^[0-9]{1,32}$/.test(appId) || appSecret === "") {
      composed.refused.push(
        "facebook: SOCIAL_META_APP_ID (numeric) and SOCIAL_META_APP_SECRET are required"
      );
    } else {
      const exchanger = createFacebook({ appId, appSecret, http });
      // Issue #1825, audit L-d: the failure vocabulary is declared, not
      // inferred, and checked here where the connector is composed (the same
      // rule as `composeTokenRefreshers`).
      const problem = exchangeFailureCodesProblem(exchanger.failureCodes);

      if (problem) composed.refused.push(`facebook: ${problem}`);
      else composed.exchangers.push(exchanger);
    }
  }

  // Issue #1147: Instagram Professional (Instagram Login). Its own switch, its
  // own app id and its own app secret: the Instagram app of the Meta dashboard
  // has an Instagram App ID and Secret that are NOT the Meta app's. The secret
  // name keeps the `SOCIAL_META_APP_SECRET` prefix on purpose: every placement
  // guard (config:validate for the web environment, the dispatcher's start-up
  // refusal, the minting-authority sweep) matches that prefix, so this secret is
  // refused wherever the Facebook one is, without a second list to forget.
  if (isSocialTokenInstagramEnabled(env)) {
    const appId = env.SOCIAL_INSTAGRAM_APP_ID?.trim() ?? "";
    const appSecret = env.SOCIAL_META_APP_SECRET_INSTAGRAM?.trim() ?? "";

    if (!isExplicitlyNonProduction(env)) {
      composed.refused.push(
        "instagram: not production-ready (ADR-0174 Q10: Meta app review and business verification come first); refused unless APP_ENV is explicitly development or test"
      );
    } else if (!/^[0-9]{1,32}$/.test(appId) || appSecret === "") {
      composed.refused.push(
        "instagram: SOCIAL_INSTAGRAM_APP_ID (numeric) and SOCIAL_META_APP_SECRET_INSTAGRAM are required"
      );
    } else {
      const exchanger = createInstagram({ appId, appSecret, http });
      const problem = exchangeFailureCodesProblem(exchanger.failureCodes);

      if (problem) composed.refused.push(`instagram: ${problem}`);
      else composed.exchangers.push(exchanger);
    }
  }

  return composed;
}
