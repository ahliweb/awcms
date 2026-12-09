/**
 * What the three Instagram connector files share (Issue #1147): the API
 * product, hosts and version, the id and token shapes, the scopes, and one
 * request helper that tells "the request never left this process" from "an
 * answer came back". No provider call is made here.
 *
 * ## The API product this connector speaks
 *
 * **Instagram API with Instagram Login** (Meta's "Business Login for
 * Instagram"): hosts `graph.instagram.com` (data, token exchange and refresh)
 * and `api.instagram.com` (the one-time code exchange), the permissions
 * `instagram_business_basic` and `instagram_business_content_publish`, an
 * Instagram User access token. It needs NO Facebook Page and handles
 * Professional (Business or Creator) accounts only. The Facebook-Login product
 * (host `graph.facebook.com`, a Page token, `instagram_basic`,
 * `instagram_content_publish`) and the Unified Login recommendation for new
 * integrations are NOT implemented; choosing between them is an open decision
 * recorded in the module README (the issue allows either, the matrix of
 * ADR-0148 does not pick one).
 *
 * Verified against developers.facebook.com on 2026-12-09 (see the README for
 * the table and for what could NOT be verified). Meta versions the Graph API:
 * re-verify before the Q10 gate is lifted.
 */
import type { SocialPublishHttp } from "../domain/social-publish-adapter";

/** The version every example of the Instagram Login documentation used on 2026-12-09. */
export const INSTAGRAM_GRAPH_API_VERSION = "v27.0";
export const INSTAGRAM_GRAPH_ORIGIN = "https://graph.instagram.com";
/** The host of `POST /oauth/access_token` (the authorisation-code exchange). */
export const INSTAGRAM_AUTH_ORIGIN = "https://api.instagram.com";
export const INSTAGRAM_AUTHORIZE_URL =
  "https://www.instagram.com/oauth/authorize";

/**
 * An Instagram professional account id (`user_id` of `GET /me`, the `<IG_ID>` of
 * the publishing endpoints): digits, no leading zero. The same shape the
 * account registry already demands of a `professional_account`
 * (`provider-matrix.ts`), because it becomes a URL path segment.
 */
export const INSTAGRAM_ACCOUNT_ID = /^[1-9][0-9]{0,31}$/;
/** A media or container id the Graph API answers with: digits. */
export const INSTAGRAM_MEDIA_ID = /^[1-9][0-9]{0,31}$/;

/**
 * The permissions this slice asks for and may ever hold (the allow-list of the
 * refresher, audit L4): reading the profile (`GET /me`) and publishing. Comment
 * and message permissions are NOT here: they belong to the engagement slices.
 */
export const INSTAGRAM_PUBLISH_SCOPES: readonly string[] = [
  "instagram_business_basic",
  "instagram_business_content_publish"
];

/** A token is opaque, printable, bounded. Anything else is never stored. */
export const INSTAGRAM_TOKEN_SHAPE = /^[\x21-\x7e]{16,2048}$/;
export const INSTAGRAM_SCOPE_SHAPE = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * `account_type` of `GET /me`: documented as `Business` or `Media_Creator`
 * (compared case-insensitively). Anything else is not a Professional account.
 */
export function isProfessionalAccountType(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.toLowerCase() === "business" ||
      value.toLowerCase() === "media_creator")
  );
}

/** `ssrfSafeFetch` refusals that mean the request never left this process. */
export const NOT_SENT_REASONS: ReadonlySet<string> = new Set([
  "invalid_url",
  "scheme_not_allowed",
  "credentials_in_url",
  "dns_resolution_failed",
  "blocked_address"
]);

/**
 * The documentation shows some answers wrapped as `{"data": [ {...} ]}` (the
 * code exchange, `GET /me`) and the token endpoints flat. Both are read; an
 * answer that is neither a record nor a one-record `data` array is `null`.
 */
export function firstRecord(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;

  const data = (body as { data?: unknown }).data;

  if (Array.isArray(data)) {
    const first = data[0];

    return first && typeof first === "object" && !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : null;
  }

  return body as Record<string, unknown>;
}

export type GraphAnswer =
  | { kind: "not_sent" }
  | { kind: "lost" }
  | {
      kind: "answer";
      status: number;
      body: unknown;
      usageHeader: string | null;
    };

/**
 * One request through the connector's `SocialPublishHttp` (`ssrfSafeFetch`: no
 * redirect, bounded time and size). The body is parsed as JSON or is `null`;
 * nothing of it is kept beyond what the caller extracts.
 */
export async function graphRequest(
  http: SocialPublishHttp,
  url: string,
  init: {
    method: "GET" | "POST";
    token?: string;
    json?: Record<string, string>;
    form?: Record<string, string>;
  }
): Promise<GraphAnswer> {
  const headers: Record<string, string> = { Accept: "application/json" };
  let body: string | undefined;

  // The token goes in the Authorization header, never the URL or the body.
  if (init.token) headers.Authorization = `Bearer ${init.token}`;

  if (init.json) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  }

  const result = await http(url, { method: init.method, headers, body });

  if (!result.ok) {
    return NOT_SENT_REASONS.has(result.reason)
      ? { kind: "not_sent" }
      : { kind: "lost" };
  }

  let parsed: unknown = null;

  try {
    parsed = await result.response.json();
  } catch {
    parsed = null;
  }

  return {
    kind: "answer",
    status: result.response.status,
    body: parsed,
    usageHeader: result.response.headers.get("x-business-use-case-usage")
  };
}

/** Rejects with `AbortError` when `signal` fires; the request already on the wire is not cancelled by this. */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
