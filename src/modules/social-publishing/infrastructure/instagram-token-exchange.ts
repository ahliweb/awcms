/**
 * The Instagram half of the token exchange (ADR-0174 section 2, Issue #1147):
 * turn one person's authorisation code into ONE long-lived Instagram User
 * access token for the ONE Professional account they connected.
 *
 * ## Off by default, and not production-ready
 *
 * Composed only when the `SOCIAL_TOKEN_INSTAGRAM_ENABLED` switch is exactly true (default off), and
 * `config:validate` plus the job itself refuse that switch on a production
 * deployment (the Q10 gate: Meta app review and business verification).
 *
 * ## The calls (verified against developers.facebook.com on 2026-12-09)
 *
 * Instagram grants to one profile, so the answer is a `grant` (one connection,
 * one token), not Facebook's per-Page `subjects`:
 *
 * 1. `POST https://api.instagram.com/oauth/access_token` (form body:
 *    `client_id`, `client_secret`, `grant_type=authorization_code`,
 *    `redirect_uri`, `code`): a short-lived (one hour) token, `user_id` and
 *    `permissions`. The code is single use and valid one hour; a `#_` suffix
 *    on a code is not part of it and is stripped. The documentation lists no
 *    PKCE parameter, so none is sent.
 * 2. `GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token
 *    &client_secret=...&access_token=...`: a long-lived (60 days) token. The
 *    documentation shows this as a GET with both values in the query and says it
 *    "must be made in server-side code"; it shows no other form. The URL is the
 *    only place a secret travels in a query, it is never logged (the guard logs
 *    no URL, a failure is a closed code), and a redirect is never followed.
 * 3. `GET /v27.0/me?fields=user_id,account_type` with the long-lived token as a
 *    Bearer header: the account must be `Business` or `Media_Creator`.
 *
 * The short-lived token and the code live in local variables only. The
 * long-lived token is returned as the grant's access token and is the only
 * token stored. No refresh token exists for this product: the long-lived token
 * itself is refreshed (`instagram-token-refresh.ts`).
 *
 * ## What the exchange does NOT bind
 *
 * The result has no subject id for a single-profile grant, so the connection is
 * not tied to an Instagram account id here. The publish adapter checks
 * `GET /me` against the account's external id on EVERY publish and answers
 * `needs_reauth` on a mismatch. The follow-up that can bind it earlier is
 * ADR-0170's verification claim, a separate decision.
 *
 * ## Errors
 *
 * Closed codes only, never Graph text. A request that provably never left is
 * still a FAILED exchange (the job already deleted the code), and any answer
 * lost after the request may have left is `unknown: true`.
 */
import type {
  ChannelTokenExchanger,
  TokenExchangeInput,
  TokenExchangeResult
} from "../../channel-accounts/domain/channel-token-exchange";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import { isSocialTokenInstagramEnabled } from "../domain/social-publishing-constants";
import {
  INSTAGRAM_ACCOUNT_ID,
  INSTAGRAM_AUTH_ORIGIN,
  INSTAGRAM_GRAPH_API_VERSION,
  INSTAGRAM_GRAPH_ORIGIN,
  INSTAGRAM_SCOPE_SHAPE,
  INSTAGRAM_TOKEN_SHAPE,
  firstRecord,
  graphRequest,
  isProfessionalAccountType,
  type GraphAnswer
} from "./instagram-graph";

// The switch is defined in the domain constants (the web composition root reads
// it without importing this token-minting file); re-exported for the callers
// that always imported it from here.
export { isSocialTokenInstagramEnabled };

/** The scope the connector exists for: without it a grant could not publish. */
const PUBLISH_SCOPE = "instagram_business_content_publish";

/**
 * Longest token life accepted: the documented 60 days with slack (90). It must
 * stay far inside the database guard (an expiry at most one year ahead,
 * sql/479 and sql/830), so an answer outside it is refused here with a closed
 * code instead of reaching a swap the database would refuse.
 */
export const INSTAGRAM_MAX_EXPIRES_IN_SECONDS = 90 * 24 * 3600;

const CALL_STEPS = [
  "IG_CODE_EXCHANGE",
  "IG_LONG_LIVED",
  "IG_IDENTITY"
] as const;
const CALL_FAILURES = [
  "NOT_SENT",
  "ANSWER_LOST",
  "UPSTREAM",
  "REFUSED",
  "UNREADABLE"
] as const;

/**
 * The closed vocabulary of failure codes this exchanger returns: each of the
 * three calls fails in five ways, plus the two decisions it takes on what it
 * read. The job audits a code only when it is in this set.
 */
export const INSTAGRAM_EXCHANGE_FAILURE_CODES: readonly string[] = [
  ...CALL_STEPS.flatMap((step) =>
    CALL_FAILURES.map((failure) => `${step}_${failure}`)
  ),
  "IG_ACCOUNT_NOT_PROFESSIONAL",
  "IG_PUBLISH_SCOPE_MISSING"
];

export type InstagramTokenExchangeOptions = {
  /** The Instagram App ID (numeric), public. */
  appId: string;
  /** The Instagram App secret. Held by the token job only. */
  appSecret: string;
  http: SocialPublishHttp;
  /** Tests only: other origins (still behind the SSRF guard). */
  authOrigin?: string;
  graphOrigin?: string;
  /** Tests only: the clock of the expiry. */
  now?: () => Date;
};

type Step =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; code: string; unknown: boolean };

function stepOf(answer: GraphAnswer, step: string): Step {
  if (answer.kind === "not_sent") {
    return { ok: false, code: `${step}_NOT_SENT`, unknown: false };
  }

  if (answer.kind === "lost") {
    return { ok: false, code: `${step}_ANSWER_LOST`, unknown: true };
  }

  if (answer.status >= 500) {
    return { ok: false, code: `${step}_UPSTREAM`, unknown: true };
  }

  if (answer.status < 200 || answer.status >= 300) {
    return { ok: false, code: `${step}_REFUSED`, unknown: false };
  }

  const record = firstRecord(answer.body);

  return record === null
    ? { ok: false, code: `${step}_UNREADABLE`, unknown: true }
    : { ok: true, record };
}

function tokenOf(record: Record<string, unknown>): string | null {
  const token = record.access_token;

  return typeof token === "string" && INSTAGRAM_TOKEN_SHAPE.test(token)
    ? token
    : null;
}

/** `permissions` is a comma-separated string (an array is read too). */
function scopesOf(value: unknown): string[] {
  const parts =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value)
        ? value
        : [];

  return parts
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter((part) => INSTAGRAM_SCOPE_SHAPE.test(part));
}

export function createInstagramTokenExchanger(
  options: InstagramTokenExchangeOptions
): ChannelTokenExchanger {
  const authBase = options.authOrigin ?? INSTAGRAM_AUTH_ORIGIN;
  const graphOrigin = options.graphOrigin ?? INSTAGRAM_GRAPH_ORIGIN;
  const clock = options.now ?? (() => new Date());

  return {
    provider: "instagram",
    failureCodes: INSTAGRAM_EXCHANGE_FAILURE_CODES,

    async exchange(input: TokenExchangeInput): Promise<TokenExchangeResult> {
      const fail = (code: string, unknown: boolean): TokenExchangeResult => ({
        outcome: "failed",
        code,
        unknown
      });

      // 1. code -> short-lived token. A `#_` suffix is not part of the code.
      const code = input.code.endsWith("#_")
        ? input.code.slice(0, -2)
        : input.code;
      const first = stepOf(
        await graphRequest(options.http, `${authBase}/oauth/access_token`, {
          method: "POST",
          form: {
            client_id: options.appId,
            client_secret: options.appSecret,
            grant_type: "authorization_code",
            redirect_uri: input.redirectUri,
            code
          }
        }),
        "IG_CODE_EXCHANGE"
      );

      if (!first.ok) return fail(first.code, first.unknown);

      const shortToken = tokenOf(first.record);

      if (shortToken === null) return fail("IG_CODE_EXCHANGE_UNREADABLE", true);

      const grantedScopes = scopesOf(first.record.permissions);

      // 2. short-lived -> long-lived. Documented as a GET with the secret and
      // the token in the query; nothing logs a URL.
      const longQuery = new URLSearchParams({
        grant_type: "ig_exchange_token",
        client_secret: options.appSecret,
        access_token: shortToken
      });
      const second = stepOf(
        await graphRequest(
          options.http,
          `${graphOrigin}/access_token?${longQuery.toString()}`,
          { method: "GET" }
        ),
        "IG_LONG_LIVED"
      );

      if (!second.ok) return fail(second.code, second.unknown);

      const longToken = tokenOf(second.record);
      const expiresIn = second.record.expires_in;

      if (
        longToken === null ||
        typeof expiresIn !== "number" ||
        !Number.isInteger(expiresIn) ||
        expiresIn < 1 ||
        expiresIn > INSTAGRAM_MAX_EXPIRES_IN_SECONDS
      ) {
        return fail("IG_LONG_LIVED_UNREADABLE", true);
      }

      // 3. Whose token is it, and is it a Professional account?
      const third = stepOf(
        await graphRequest(
          options.http,
          `${graphOrigin}/${INSTAGRAM_GRAPH_API_VERSION}/me?fields=user_id,account_type`,
          { method: "GET", token: longToken }
        ),
        "IG_IDENTITY"
      );

      if (!third.ok) return fail(third.code, third.unknown);

      const userId = third.record.user_id;

      if (
        typeof userId !== "string" ||
        !INSTAGRAM_ACCOUNT_ID.test(userId) ||
        typeof third.record.account_type !== "string"
      ) {
        return fail("IG_IDENTITY_UNREADABLE", true);
      }

      if (!isProfessionalAccountType(third.record.account_type)) {
        return fail("IG_ACCOUNT_NOT_PROFESSIONAL", false);
      }

      if (!grantedScopes.includes(PUBLISH_SCOPE)) {
        return fail("IG_PUBLISH_SCOPE_MISSING", false);
      }

      return {
        outcome: "grant",
        accessToken: longToken,
        refreshToken: null,
        expiresAt: new Date(clock().getTime() + expiresIn * 1000),
        refreshExpiresAt: null,
        grantedScopes,
        // Issue #2010: `/me` already told us whose token this is, and the
        // connection is bound to it so an operator cannot register another
        // business's account against this grant.
        externalSubjectId: userId
      };
    }
  };
}
