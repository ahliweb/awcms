/**
 * The ONE place a Telegram Bot API URL is built and a Bot API answer is parsed
 * for the CUSTOMER-side Telegram code: `telegram_engagement` (conversations,
 * `getMe`, webhooks) and `social_publishing` (channel posts, ADR-0152 E3 and
 * TG9, Issue #1157). Not `telegram_delivery`, which is staff-only and keeps its
 * own copy on purpose (ADR-0152 section 1, TG1).
 *
 * ## Why this is neutral ground, not a module file
 *
 * Two modules send through the same Bot API with the same token shape and the
 * same failure modes. A second client would be a second place to forget that
 * the token sits in the URL PATH. Putting the builder and the parser here keeps
 * one definition without making one module import the other (a cross-module
 * import needs a declared edge, `tests/module-boundary.test.ts`).
 * `tests/telegram-engagement-boundary.test.ts` holds that this file is the only
 * one of the customer-side code that contains the URL template.
 *
 * ## What this file does NOT do
 *
 * It sends nothing. The caller owns the transport (`ssrfSafeFetch`, a timeout,
 * an abort signal, no redirect) and decides what a result means. It returns a
 * URL only to the caller that is about to hand it to a transport; the URL is
 * never logged, thrown or stored. A malformed token yields `null` before any
 * URL exists, so a crafted "token" cannot re-point the request.
 */
export const TELEGRAM_API_HOST = "api.telegram.org";
const TELEGRAM_API_ORIGIN = "https://api.telegram.org";

/** Bot token shape, whole-string (`<id>:<secret>`), as BotFather issues it. */
export const BOT_TOKEN_PATTERN = /^\d{5,20}:[A-Za-z0-9_-]{30,}$/;

const TOKEN_IN_TEXT = /(?:bot)?\d{5,20}:[A-Za-z0-9_-]{30,}/g;
const NUMBER_RUN = /-?\d{6,}/g;

/**
 * Text that may carry a bot token, safe to classify on and to log: the exact
 * token when known, anything shaped like one, and long digit runs (chat and
 * user ids) removed, bounded. `telegram_engagement` layers its own callback
 * token shape on top (`telegram-engagement-redaction.ts`).
 */
export function redactBotApiText(
  text: string,
  token?: string | null,
  maxLength = 200
): string {
  let result = text;

  if (token && token.length >= 8) {
    result = result.split(token).join("[redacted]");
  }

  return result
    .replace(TOKEN_IN_TEXT, "[redacted]")
    .replace(NUMBER_RUN, "[number]")
    .slice(0, maxLength);
}

/**
 * The closed list of methods customer-side code may call. A method name is
 * never taken from a request or from stored data.
 */
export const BOT_API_METHODS = [
  "getMe",
  "setWebhook",
  "deleteWebhook",
  "getWebhookInfo",
  "sendMessage",
  "answerCallbackQuery",
  // Issue #1157: channel publishing and the admin-rights verification (E3).
  "getChat",
  "getChatMember",
  "sendPhoto"
] as const;

export type BotApiMethod = (typeof BOT_API_METHODS)[number];

/**
 * The URL of one Bot API method for one token, or `null` when the token is not
 * shaped like one or the host would not be the pinned Telegram host. The token
 * goes into a URL PATH, so anything but its exact shape is refused before a URL
 * exists.
 */
export function buildBotApiUrl(
  token: string,
  method: BotApiMethod
): string | null {
  if (!BOT_TOKEN_PATTERN.test(token)) return null;

  const url = `${TELEGRAM_API_ORIGIN}/bot${token}/${method}`;

  return new URL(url).hostname === TELEGRAM_API_HOST ? url : null;
}

/** Telegram answered `ok: true` with a 2xx. */
export type BotApiParsedOk = { kind: "ok"; result: unknown };

/** Telegram answered `ok: false` (or a non-2xx, or text that is not JSON). */
export type BotApiParsedError = {
  kind: "error";
  httpStatus: number;
  /** Telegram's numeric `error_code`. */
  errorCode: number | null;
  /** Seconds, only when Telegram sent `parameters.retry_after` (1 to 86400). */
  retryAfterSeconds: number | null;
  /** `parameters.migrate_to_chat_id` present: the chat became a supergroup. */
  migrated: boolean;
  /** Redacted and bounded. For CLASSIFICATION only; never stored as a code. */
  description: string;
};

export type BotApiParsed = BotApiParsedOk | BotApiParsedError;

/**
 * Turns one answer into a value. `redact` is applied to the provider's
 * description, so a description that echoed the URL cannot carry the token out.
 */
export function parseBotApiEnvelope(
  status: number,
  text: string,
  redact: (text: string) => string
): BotApiParsed {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      kind: "error",
      httpStatus: status,
      errorCode: null,
      retryAfterSeconds: null,
      migrated: false,
      description: redact(text)
    };
  }

  const record =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};

  if (record.ok === true && status >= 200 && status < 300) {
    return { kind: "ok", result: record.result };
  }

  const parameters =
    typeof record.parameters === "object" && record.parameters !== null
      ? (record.parameters as Record<string, unknown>)
      : {};
  const retryAfter = parameters.retry_after;

  return {
    kind: "error",
    httpStatus: status,
    errorCode: typeof record.error_code === "number" ? record.error_code : null,
    retryAfterSeconds:
      typeof retryAfter === "number" && retryAfter > 0 && retryAfter <= 86_400
        ? Math.ceil(retryAfter)
        : null,
    migrated: typeof parameters.migrate_to_chat_id === "number",
    description: redact(
      typeof record.description === "string" ? record.description : ""
    )
  };
}
