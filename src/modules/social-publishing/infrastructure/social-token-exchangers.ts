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
import { createFacebookTokenExchanger } from "./facebook-token-exchange";

export function isSocialTokenFacebookExchangeEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED === "true";
}

/**
 * Security audit L5 of PR #1638: the Q10 gate fails closed. Only an
 * EXPLICIT non-production `APP_ENV` (`development` or `test`) lets a connector
 * be composed; unset, blank or any other value counts as production.
 */
export function isExplicitlyNonProduction(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const appEnv = env.APP_ENV?.trim();

  return appEnv === "development" || appEnv === "test";
}

export type ComposedExchangers = {
  exchangers: ChannelTokenExchanger[];
  /** Closed reasons a switched-on connector was NOT composed (logged by the job, which then exits non-zero). */
  refused: string[];
};

export function composeTokenExchangers(
  http: SocialPublishHttp,
  env: NodeJS.ProcessEnv = process.env,
  /** Tests only: another Facebook connector, to prove a bad vocabulary is refused. */
  createFacebook: typeof createFacebookTokenExchanger = createFacebookTokenExchanger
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

  return composed;
}
