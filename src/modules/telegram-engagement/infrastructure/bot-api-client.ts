/**
 * The outbound HTTP seam of `telegram_engagement` (ADR-0152 sections 3 and 5).
 * Its own transport, not `telegram_delivery`'s (TG1); the URL builder and the
 * answer parser are shared with `social_publishing` (Issue #1157).
 *
 * Every call goes through `ssrfSafeFetch` to the constant host
 * `api.telegram.org`, under a timeout, with no redirect followed (a 30x is either
 * a fault or an attempt to move a request whose PATH holds the token). The
 * caller supplies a method name from a closed list and a JSON body, never a URL.
 *
 * ## The token never leaves this file
 *
 * The URL is built from the token and the method name by the shared builder
 * (`_shared/telegram-bot-api.ts`, the one place the template exists, Issue
 * #1157) and is never returned, logged or thrown. What leaves is a parsed outcome with fixed codes;
 * any provider text is passed through `redactProviderText` first, so a test
 * fake or a future guard that echoes the URL cannot reintroduce the leak.
 *
 * ## Delivery uncertainty
 *
 * A guard refusal happens before anything is sent (`not_sent`). A network error
 * or timeout may happen AFTER Telegram accepted the message, so it is
 * `uncertain` and the dispatcher never blindly retries it (ADR-0152 TG10).
 */
import { ssrfSafeFetch } from "../../../lib/auth/ssrf-guard";
import { recordProviderHttpStatusClass } from "../../../lib/observability/provider-http-class";
import {
  buildBotApiUrl,
  parseBotApiEnvelope,
  type BotApiMethod,
  type BotApiParsedError
} from "../../_shared/telegram-bot-api";
import { redactProviderText } from "../domain/telegram-engagement-redaction";

export type { BotApiMethod } from "../../_shared/telegram-bot-api";
export { TELEGRAM_API_HOST } from "../../_shared/telegram-bot-api";

const MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Closed provider-family label of the status-class counter (Issue #1412); a literal, never tenant or token derived. */
export const TELEGRAM_ENGAGEMENT_PROVIDER_FAMILY = "telegram-engagement";

export type BotApiOutcome =
  | { kind: "ok"; result: unknown }
  /** Telegram answered `ok: false` (or a non-2xx); `errorCode` is its numeric code. */
  | {
      kind: "error";
      httpStatus: number;
      errorCode: number | null;
      retryAfterSeconds: number | null;
      /** Redacted, bounded; for a stored diagnostic code mapping only. */
      description: string;
    }
  /** Nothing left this process (a guard refusal or a malformed token). */
  | { kind: "not_sent"; reason: string }
  /** The request may or may not have reached Telegram (network error, timeout). */
  | { kind: "uncertain"; reason: string };

export type BotApiTransport = (
  token: string,
  method: BotApiMethod,
  body: Record<string, unknown>,
  timeoutMs: number
) => Promise<BotApiOutcome>;

function parseEnvelope(
  status: number,
  text: string,
  token: string
): BotApiOutcome {
  const parsed = parseBotApiEnvelope(status, text, (description) =>
    redactProviderText(description, token)
  );

  if (parsed.kind === "ok") return parsed;

  const { migrated: _migrated, ...error }: BotApiParsedError = parsed;

  return error;
}

export type BotApiFetcher = typeof ssrfSafeFetch;

/** The transport over an injectable fetcher, so a test drives the real status-class wiring without the network. */
export function createBotApiTransport(fetcher: BotApiFetcher): BotApiTransport {
  return async (token, method, body, timeoutMs) => {
    // The token goes into a URL PATH: anything but its exact shape could re-point
    // the request, so it is refused before a URL exists (the shared builder).
    const url = buildBotApiUrl(token, method);

    if (url === null) {
      return { kind: "not_sent", reason: "INVALID_CREDENTIAL_SHAPE" };
    }

    const result = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      maxRedirects: 0
    });

    if (!result.ok) {
      // `request_failed` covers a timeout and a dropped connection, either of
      // which can follow a request Telegram already accepted.
      // A response too large to read was still a response to a sent request.
      return result.reason === "request_failed" ||
        result.reason === "response_too_large"
        ? { kind: "uncertain", reason: "REQUEST_FAILED" }
        : { kind: "not_sent", reason: "OUTBOUND_REFUSED" };
    }

    recordProviderHttpStatusClass(
      TELEGRAM_ENGAGEMENT_PROVIDER_FAMILY,
      result.response.status
    );

    return parseEnvelope(
      result.response.status,
      await result.response.text(),
      token
    );
  };
}

export const defaultBotApiTransport: BotApiTransport =
  createBotApiTransport(ssrfSafeFetch);

/** For tests: builds an outcome exactly as the default transport would. */
export function parseBotApiResponseForTests(
  status: number,
  text: string,
  token: string
): BotApiOutcome {
  return parseEnvelope(status, text, token);
}
