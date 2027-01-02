/**
 * The confirm and unsubscribe links of a reply subscription (Issue #2592):
 * what the confirmation mail carries and what a link action accepts. Pure: no
 * database, no I/O.
 */
import { declaredSiteScheme } from "../../../lib/http/site-origin";

/**
 * The template of the confirmation mail: a base category of `email`, like the
 * ones other modules send through an optional capability, so `comments` needs
 * no dependency on `email`.
 */
export const COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY =
  "comments.reply_confirmation";

/** How long a confirmation link works. */
export const CONFIRMATION_TTL_SECONDS = 24 * 60 * 60;

export const SUBSCRIPTION_PAGE_PATH = "/comment-subscription";

export type SubscriptionLinkAction = "confirm" | "unsubscribe";

/**
 * The origin of the declared `APP_URL`, or `null`. There is no fallback: a link
 * to `localhost` is useless in a mail, and the host of the request is chosen by
 * whoever sent the request.
 */
export function resolveTrustedLinkOrigin(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (declaredSiteScheme(env) === null) return null;

  return new URL(env.APP_URL!.trim()).origin;
}

/**
 * The token is in the fragment, which a browser does not send: it reaches no
 * server log, proxy log or `Referer`. The page script reads it there.
 */
export function buildSubscriptionLink(
  origin: string,
  action: SubscriptionLinkAction,
  tenantCode: string,
  token: string
): string {
  const url = new URL(SUBSCRIPTION_PAGE_PATH, origin);
  url.searchParams.set("action", action);
  url.searchParams.set("tenant", tenantCode);
  url.hash = `token=${token}`;

  return url.toString();
}

const EMAIL_SHAPE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const MAX_EMAIL_LENGTH = 254;

export function isDeliverableSubscriberAddress(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(value);
}

/** The address a mail limit counts: `name+tag@host` is the mailbox of `name@host`. */
export function confirmationLimitAddress(normalizedEmail: string): string {
  return normalizedEmail.replace(/\+[^@]*@/, "@");
}

/** 32 random bytes in base64url. */
const LINK_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedSubscriptionLinkToken(
  value: unknown
): value is string {
  return typeof value === "string" && LINK_TOKEN_SHAPE.test(value);
}

const MAX_TENANT_CODE_LENGTH = 100;

export type SubscriptionActionInput = { tenantCode: string; token: string };

/** The body of a link action: exactly `tenantCode` and `token`, or `null`. */
export function parseSubscriptionActionBody(
  body: unknown
): SubscriptionActionInput | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }

  const { tenantCode, token, ...unknown } = body as Record<string, unknown>;

  if (
    Object.keys(unknown).length > 0 ||
    typeof tenantCode !== "string" ||
    tenantCode.length === 0 ||
    tenantCode.length > MAX_TENANT_CODE_LENGTH ||
    // PostgreSQL refuses a NUL in a text parameter.
    tenantCode.includes("\u0000") ||
    !isWellFormedSubscriptionLinkToken(token)
  ) {
    return null;
  }

  return { tenantCode, token };
}
