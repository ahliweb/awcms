/**
 * The Facebook half of the token exchange (ADR-0174 section 2, slice S2,
 * Issue #1473): turn one person's authorisation code into ONE Page access
 * token per Page they granted, and discard the person's own (user) token.
 *
 * ## NOT production-ready, and off by default
 *
 * Composed only when `SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED="true"` (default
 * off), and `config:validate` plus the job itself refuse that switch on a
 * production deployment: Meta app review and business verification are a HARD
 * gate before the connector is production-ready (owner decision Q10), and every
 * provider behaviour below is marked **needs verification** in ADR-0174 and
 * has not been confirmed against current Graph API documentation. This file is
 * the reviewed SHAPE of the exchange, exercised against a fake Graph in tests;
 * a connector slice must verify each call before the gate is lifted.
 *
 * ## The calls (all needs verification)
 *
 * 1. `POST /oauth/access_token` with the code, the redirect URI, the app id
 *    and the app secret (in the form body, never the URL) and the PKCE
 *    verifier when the flow had one: a short-lived USER token.
 * 2. `POST /oauth/access_token` with `grant_type=fb_exchange_token`: a
 *    long-lived USER token (a Page token derived from it is documented as not
 *    expiring).
 * 3. `GET /me/permissions`: the scopes the person actually granted.
 * 4. `GET /me/accounts?fields=id,access_token,tasks`, paged with our own
 *    `after` cursor (a provider `next` URL carries the token in its query and
 *    is never followed): each Page's own token. Only Pages on which the person
 *    holds `CREATE_CONTENT` are kept (the publish edge requires it).
 *
 * The user token lives in local variables of {@link exchange} only: it is
 * never returned, written, logged or put in an error (owner decision Q2 (a)).
 * Every token is sent as an `Authorization: Bearer` header. No
 * `appsecret_proof` is ever computed (owner decision Q6: the setting stays OFF
 * for the publishing app, so the dispatcher never needs the app secret).
 *
 * ## Errors
 *
 * Closed codes only, never Graph text. A request that provably never left
 * (`ssrfSafeFetch` refused it before sending) is still a FAILED exchange, not a
 * retry: the job has already deleted the code, so the person authorises again.
 * Any answer lost after the request may have left is `unknown: true`.
 */
import type {
  ChannelTokenExchanger,
  ExchangedSubject,
  TokenExchangeInput,
  TokenExchangeResult
} from "../../channel-accounts/domain/channel-token-exchange";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import {
  FACEBOOK_GRAPH_API_VERSION,
  FACEBOOK_GRAPH_ORIGIN,
  FACEBOOK_PAGE_ID
} from "./facebook-pages-adapter";

/** Mirrors `MAX_DERIVED_CONNECTIONS_PER_GRANT` and the sql/482 guard. */
export const FACEBOOK_MAX_PAGES_PER_GRANT = 50;

/** At most this many `/me/accounts` pages are read (bounded, whatever the provider says). */
const MAX_ACCOUNT_PAGES = 5;

/** A token is opaque, printable, bounded. Anything else is not stored. */
const TOKEN_SHAPE = /^[\x21-\x7e]{16,2048}$/;
const SCOPE_SHAPE = /^[a-z][a-z0-9_]{1,63}$/;
const CURSOR_SHAPE = /^[A-Za-z0-9_=-]{1,512}$/;

export type FacebookTokenExchangeOptions = {
  appId: string;
  appSecret: string;
  http: SocialPublishHttp;
  /** Tests only: another Graph origin (still behind the SSRF guard). */
  graphOrigin?: string;
};

/**
 * The closed vocabulary of failure codes this exchanger returns (issue #1825,
 * audit L-d of PR #1824): each of the four Graph calls fails in one of five
 * ways (`call` below), plus the two codes it decides on what it read. The job
 * audits a code only when it is in this set.
 */
const FACEBOOK_CALL_STEPS = [
  "FB_CODE_EXCHANGE",
  "FB_LONG_LIVED",
  "FB_PERMISSIONS",
  "FB_PAGES"
] as const;
const FACEBOOK_CALL_FAILURES = [
  "NOT_SENT",
  "ANSWER_LOST",
  "UPSTREAM",
  "REFUSED",
  "UNREADABLE"
] as const;

export const FACEBOOK_EXCHANGE_FAILURE_CODES: readonly string[] = [
  ...FACEBOOK_CALL_STEPS.flatMap((step) =>
    FACEBOOK_CALL_FAILURES.map((failure) => `${step}_${failure}`)
  ),
  "FB_PAGE_TOKEN_IS_USER_TOKEN",
  "FB_TOO_MANY_PAGES"
];

type Step<T> = { ok: true; value: T } | { ok: false; failure: Failure };
type Failure = { code: string; unknown: boolean };

/** `ssrfSafeFetch` refusals that mean the request never left this process. */
const NOT_SENT_REASONS: ReadonlySet<string> = new Set([
  "invalid_url",
  "scheme_not_allowed",
  "credentials_in_url",
  "dns_resolution_failed",
  "blocked_address"
]);

function form(fields: Record<string, string | null>): string {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) params.set(key, value);
  }

  return params.toString();
}

export function createFacebookTokenExchanger(
  options: FacebookTokenExchangeOptions
): ChannelTokenExchanger {
  const base = `${options.graphOrigin ?? FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_API_VERSION}`;

  async function call(
    url: string,
    init: { method: "GET" | "POST"; token?: string; body?: string },
    code: string
  ): Promise<Step<Record<string, unknown>>> {
    const headers: Record<string, string> = { Accept: "application/json" };

    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }

    const result = await options.http(url, {
      method: init.method,
      headers,
      body: init.body
    });

    if (!result.ok) {
      const notSent = NOT_SENT_REASONS.has(result.reason);

      return {
        ok: false,
        failure: {
          code: notSent ? `${code}_NOT_SENT` : `${code}_ANSWER_LOST`,
          unknown: !notSent
        }
      };
    }

    let parsed: unknown = null;

    try {
      parsed = await result.response.json();
    } catch {
      parsed = null;
    }

    const status = result.response.status;

    if (status >= 500) {
      return {
        ok: false,
        failure: { code: `${code}_UPSTREAM`, unknown: true }
      };
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        failure: { code: `${code}_REFUSED`, unknown: false }
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        failure: { code: `${code}_UNREADABLE`, unknown: true }
      };
    }

    return { ok: true, value: parsed as Record<string, unknown> };
  }

  function tokenOf(body: Record<string, unknown>): string | null {
    const token = body.access_token;

    return typeof token === "string" && TOKEN_SHAPE.test(token) ? token : null;
  }

  return {
    provider: "facebook",
    failureCodes: FACEBOOK_EXCHANGE_FAILURE_CODES,

    async exchange(input: TokenExchangeInput): Promise<TokenExchangeResult> {
      const fail = (failure: Failure): TokenExchangeResult => ({
        outcome: "failed",
        code: failure.code,
        unknown: failure.unknown
      });

      // 1. code -> short-lived user token (needs verification).
      const short = await call(
        `${base}/oauth/access_token`,
        {
          method: "POST",
          body: form({
            client_id: options.appId,
            client_secret: options.appSecret,
            redirect_uri: input.redirectUri,
            code: input.code,
            code_verifier: input.codeVerifier
          })
        },
        "FB_CODE_EXCHANGE"
      );

      if (!short.ok) return fail(short.failure);

      const shortToken = tokenOf(short.value);

      if (shortToken === null) {
        return fail({ code: "FB_CODE_EXCHANGE_UNREADABLE", unknown: true });
      }

      // 2. short-lived -> long-lived user token (needs verification).
      const long = await call(
        `${base}/oauth/access_token`,
        {
          method: "POST",
          body: form({
            grant_type: "fb_exchange_token",
            client_id: options.appId,
            client_secret: options.appSecret,
            fb_exchange_token: shortToken
          })
        },
        "FB_LONG_LIVED"
      );

      if (!long.ok) return fail(long.failure);

      const userToken = tokenOf(long.value);

      if (userToken === null) {
        return fail({ code: "FB_LONG_LIVED_UNREADABLE", unknown: true });
      }

      // 3. What the person actually granted (needs verification).
      const permissions = await call(
        `${base}/me/permissions`,
        { method: "GET", token: userToken },
        "FB_PERMISSIONS"
      );

      if (!permissions.ok) return fail(permissions.failure);

      const grantedScopes = Array.isArray(permissions.value.data)
        ? permissions.value.data
            .filter(
              (entry): entry is { permission: string; status: string } =>
                !!entry &&
                typeof entry === "object" &&
                typeof (entry as { permission?: unknown }).permission ===
                  "string" &&
                (entry as { status?: unknown }).status === "granted"
            )
            .map((entry) => entry.permission)
            .filter((scope) => SCOPE_SHAPE.test(scope))
        : [];

      // 4. One Page token per Page the person can publish to (needs verification).
      const subjects = new Map<string, ExchangedSubject>();
      let after: string | null = null;

      for (let page = 0; page < MAX_ACCOUNT_PAGES; page += 1) {
        const query = new URLSearchParams({
          fields: "id,access_token,tasks",
          limit: String(FACEBOOK_MAX_PAGES_PER_GRANT)
        });

        if (after !== null) query.set("after", after);

        const accounts = await call(
          `${base}/me/accounts?${query.toString()}`,
          { method: "GET", token: userToken },
          "FB_PAGES"
        );

        if (!accounts.ok) return fail(accounts.failure);

        const data = accounts.value.data;

        if (!Array.isArray(data)) {
          return fail({ code: "FB_PAGES_UNREADABLE", unknown: true });
        }

        for (const entry of data) {
          if (!entry || typeof entry !== "object") continue;

          const record = entry as {
            id?: unknown;
            access_token?: unknown;
            tasks?: unknown;
          };
          const canPublish =
            Array.isArray(record.tasks) &&
            record.tasks.includes("CREATE_CONTENT");

          // Security audit I4 of PR #1638: a "Page token" that is the user
          // token itself would store the user token under a Page (Q2).
          if (
            record.access_token === shortToken ||
            record.access_token === userToken
          ) {
            return fail({
              code: "FB_PAGE_TOKEN_IS_USER_TOKEN",
              unknown: false
            });
          }

          if (
            typeof record.id === "string" &&
            FACEBOOK_PAGE_ID.test(record.id) &&
            typeof record.access_token === "string" &&
            TOKEN_SHAPE.test(record.access_token) &&
            canPublish
          ) {
            subjects.set(record.id, {
              externalSubjectId: record.id,
              accessToken: record.access_token,
              // A Page token derived from a long-lived user token is
              // documented as not expiring (needs verification).
              expiresAt: null
            });
          }
        }

        if (subjects.size > FACEBOOK_MAX_PAGES_PER_GRANT) {
          return fail({ code: "FB_TOO_MANY_PAGES", unknown: false });
        }

        const paging = accounts.value.paging as
          { cursors?: { after?: unknown }; next?: unknown } | undefined;
        const cursor = paging?.cursors?.after;

        // A further page exists only when the provider says so with `next`;
        // its URL is never followed, only our own `after` cursor is sent.
        if (
          typeof paging?.next !== "string" ||
          typeof cursor !== "string" ||
          !CURSOR_SHAPE.test(cursor)
        ) {
          after = null;
          break;
        }

        after = cursor;
      }

      if (after !== null) {
        return fail({ code: "FB_TOO_MANY_PAGES", unknown: false });
      }

      return {
        outcome: "subjects",
        subjects: [...subjects.values()],
        grantedScopes
      };
    }
  };
}
