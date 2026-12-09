/**
 * The Instagram half of the token refresh (ADR-0174 section 4, Issue #1147):
 * extend the long-lived Instagram User access token of a live connection.
 *
 * ## The call (verified against developers.facebook.com on 2026-12-09)
 *
 * `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token
 * &access_token=<the long-lived token>`: answers `access_token`, `token_type`
 * (`bearer`) and `expires_in` (seconds; the documentation says 60 days).
 *
 * Conditions the documentation states: the token is at least 24 hours old, not
 * expired, and holds `instagram_business_basic`; a token not refreshed within
 * its 60 days expires and cannot be refreshed. The documented request carries
 * NO `client_secret`, so this refresher holds no app secret: the refresh job's
 * secret file stays free of it. The documentation shows only the query form for
 * the token (it does not say whether a Bearer header is accepted), so the token
 * travels in the query as documented; no URL is logged and no redirect followed.
 *
 * There is no refresh token and nothing rotates (`rotatesRefreshToken: false`),
 * so a lost answer is retried by the job's ordinary back-off and never ends the
 * grant. The documentation lists no error format for this endpoint: an
 * `OAuthException` 190 or an HTTP 401 or 403 is read as "the token is no longer
 * valid" (permanent, the person authorises again); a throttle code is a plain
 * failure; anything else is a plain failure that backs off, because a token
 * younger than 24 hours is refused the same way and must not end a grant.
 *
 * Off by default (`SOCIAL_TOKEN_INSTAGRAM_ENABLED`), refused outside an explicit
 * non-production deployment (the Q10 gate), exactly like the exchange.
 */
import {
  REFRESH_TOKEN_SHAPE,
  type ChannelTokenRefresher,
  type TokenRefreshInput,
  type TokenRefreshResult
} from "../../channel-accounts/domain/channel-token-refresh";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import { isExplicitlyNonProduction } from "../domain/social-publishing-constants";
import { parseGraphError } from "./facebook-pages-adapter";
import {
  INSTAGRAM_GRAPH_ORIGIN,
  INSTAGRAM_PUBLISH_SCOPES,
  firstRecord,
  graphRequest,
  raceAbort
} from "./instagram-graph";
import { isSocialTokenInstagramEnabled } from "./instagram-token-exchange";
import type { TokenRefresherFactory } from "./social-token-refreshers";

/** The documented 60 days with slack, below the transition guard's one year. */
const MAX_EXPIRES_IN_SECONDS = 400 * 24 * 3600;

export const INSTAGRAM_REFRESH_FAILURE_CODES: readonly string[] = [
  "IG_REFRESH_NOT_SENT",
  "IG_REFRESH_ANSWER_LOST",
  "IG_REFRESH_UPSTREAM",
  "IG_REFRESH_TOKEN_INVALID",
  "IG_REFRESH_RATE_LIMITED",
  "IG_REFRESH_REFUSED",
  "IG_REFRESH_UNREADABLE"
];

const THROTTLE_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002]);

export type InstagramTokenRefreshOptions = {
  http: SocialPublishHttp;
  /** Tests only: another Graph origin (still behind the SSRF guard). */
  graphOrigin?: string;
  /** Tests only: the clock of the expiry. */
  now?: () => Date;
};

export function createInstagramTokenRefresher(
  options: InstagramTokenRefreshOptions
): ChannelTokenRefresher {
  const origin = options.graphOrigin ?? INSTAGRAM_GRAPH_ORIGIN;
  const clock = options.now ?? (() => new Date());

  const failed = (
    code: string,
    permanent: boolean,
    unknown: boolean
  ): TokenRefreshResult => ({ outcome: "failed", code, permanent, unknown });

  return {
    provider: "instagram",
    allowedScopes: INSTAGRAM_PUBLISH_SCOPES,
    failureCodes: INSTAGRAM_REFRESH_FAILURE_CODES,
    rotatesRefreshToken: false,

    async refresh(input: TokenRefreshInput): Promise<TokenRefreshResult> {
      const query = new URLSearchParams({
        grant_type: "ig_refresh_token",
        access_token: input.accessToken
      });
      let answer: Awaited<ReturnType<typeof graphRequest>>;

      try {
        // The job's deadline aborts `signal`; the request already on the wire
        // cannot be cancelled by this, but its answer is never read.
        answer = await raceAbort(
          graphRequest(
            options.http,
            `${origin}/refresh_access_token?${query.toString()}`,
            { method: "GET" }
          ),
          input.signal
        );
      } catch {
        return failed("IG_REFRESH_ANSWER_LOST", false, true);
      }

      if (answer.kind === "not_sent") {
        return failed("IG_REFRESH_NOT_SENT", false, false);
      }

      if (answer.kind === "lost") {
        return failed("IG_REFRESH_ANSWER_LOST", false, true);
      }

      if (answer.status >= 500) {
        return failed("IG_REFRESH_UPSTREAM", false, true);
      }

      if (answer.status < 200 || answer.status >= 300) {
        const graph = parseGraphError(answer.body);

        if (
          answer.status === 401 ||
          answer.status === 403 ||
          graph?.code === 190 ||
          graph?.code === 102
        ) {
          return failed("IG_REFRESH_TOKEN_INVALID", true, false);
        }

        if (
          answer.status === 429 ||
          (graph?.code != null && THROTTLE_CODES.has(graph.code))
        ) {
          return failed("IG_REFRESH_RATE_LIMITED", false, false);
        }

        return failed("IG_REFRESH_REFUSED", false, false);
      }

      const record = firstRecord(answer.body);
      const token = record?.access_token;
      const expiresIn = record?.expires_in;

      if (
        typeof token !== "string" ||
        !REFRESH_TOKEN_SHAPE.test(token) ||
        typeof expiresIn !== "number" ||
        !Number.isInteger(expiresIn) ||
        expiresIn < 1 ||
        expiresIn > MAX_EXPIRES_IN_SECONDS
      ) {
        return failed("IG_REFRESH_UNREADABLE", false, true);
      }

      return {
        outcome: "refreshed",
        accessToken: token,
        // Nothing rotates: there is no refresh token for this product.
        refreshToken: null,
        expiresAt: new Date(clock().getTime() + expiresIn * 1000),
        // The answer does not say which permissions the new token carries.
        grantedScopes: null
      };
    }
  };
}

/** The factory `social-token-refreshers.ts` lists; `null` while the switch is off. */
export const instagramRefresherFactory: TokenRefresherFactory = {
  provider: "instagram",
  compose(http, env) {
    if (!isSocialTokenInstagramEnabled(env)) return null;

    if (!isExplicitlyNonProduction(env)) {
      return {
        refused:
          "not production-ready (ADR-0174 Q10: Meta app review and business verification come first); refused unless APP_ENV is explicitly development or test"
      };
    }

    return { refresher: createInstagramTokenRefresher({ http }) };
  }
};
