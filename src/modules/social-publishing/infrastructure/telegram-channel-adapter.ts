/**
 * The Telegram channel connector (Issue #1157, ADR-0157 section 3, ADR-0152
 * E3 and TG9, ADR-0148 capability C3): ONE Bot API post per job, to ONE
 * channel, with the bot token of the channel account's parent bot, through the
 * dispatcher's `ssrfSafeFetch` client.
 *
 * ## What it calls (Telegram Bot API, core.telegram.org/bots/api)
 *
 * - `getChatMember` with the bot's own id: the bot must still be an
 *   `administrator` with `can_post_messages` (the rights are re-verified at
 *   delivery, not only when the channel was connected).
 * - Text post: `sendMessage` with `chat_id` and `text` (plain text: no
 *   `parse_mode`, so the caption can never inject markup). Answer
 *   `{ ok, result: { message_id } }`.
 * - Photo post: `sendPhoto` with `chat_id`, `photo` (an https URL Telegram
 *   fetches itself, at most 5 MB) and `caption` (at most 1024 characters, the
 *   ceiling this connector applies to text posts too). JPEG and PNG only.
 * - The token is part of the URL PATH (`/bot<token>/<method>`): there is no
 *   header option. The URL is built by the shared builder
 *   (`_shared/telegram-bot-api.ts`), handed to the transport and dropped. It is
 *   never logged, thrown or returned; provider text is redacted before it is
 *   even classified; every code this file returns is from the closed list
 *   below. `maxRedirects: 0` is set by the dispatcher's client, so a 30x cannot
 *   move a request whose path holds the token.
 *
 * ## Errors
 *
 * | Telegram answer                                           | Outcome                                   |
 * | --------------------------------------------------------- | ----------------------------------------- |
 * | rights check: not an admin / no `can_post_messages`      | `needs_reauth` (the account is degraded)  |
 * | 401, 404 (token unknown)                                  | `needs_reauth`                            |
 * | 403, 400 "chat not found" (kicked, chat gone)             | `needs_reauth`                            |
 * | 429 `retry_after`                                         | `rate_limited` (nothing was processed)    |
 * | a failed READ before the post (outage, throttling)        | `rate_limited` (see below)                |
 * | 400 content or media refused                              | `rejected`                                |
 * | 5xx, 2xx without a readable `message_id`, a lost answer  | `unknown`                                 |
 * | the request never left (invalid URL, blocked address)     | `retryable`                               |
 *
 * The Bot API documents no idempotency key for these methods, so
 * `supportsIdempotencyKey` is `false`: every UNKNOWN outcome becomes
 * `needs_reconciliation` and waits for an operator (ADR-0157 section 6, M-1).
 *
 * A failed READ before the post (the rights check) proves nothing was posted,
 * so it is retryable, but the dispatcher reads any `retryable` that follows an
 * ambiguous request as `unknown` (a backstop for an adapter that does not know
 * better). That would park a post that was never sent. It is therefore
 * reported as `rate_limited` ("back off and try again"), which the dispatcher
 * retries without that conversion.
 *
 * ## What it never does
 *
 * - Fetch the media itself, follow a redirect, or call any host but
 *   `api.telegram.org` (pinned in the shared builder).
 * - Post to a group, a supergroup or a private chat: the destination must be a
 *   channel id the account names, and the rights check refuses anything else.
 * - Read a message, a member list or a contact: engagement is not in this
 *   slice.
 */
import {
  buildBotApiUrl,
  parseBotApiEnvelope,
  redactBotApiText
} from "../../_shared/telegram-bot-api";
import type {
  SocialPublishAdapter,
  SocialPublishCapabilities,
  SocialPublishOutcome,
  SocialPublishRequest
} from "../domain/social-publish-adapter";
import { isSafeLinkUrl } from "../domain/social-publish-content";
import {
  TELEGRAM_CHANNEL_ID,
  TELEGRAM_MESSAGE_ID
} from "../domain/telegram-channel-rights";
import { checkBotMembership } from "./telegram-channel-rights";

export const TELEGRAM_CAPABILITIES: SocialPublishCapabilities = {
  // Video, shorts and stories are not offered by this slice (never downgraded).
  variants: ["text", "image"],
  // The photo caption ceiling (1024); applied to text posts as well, which
  // Telegram would take up to 4096. Counted with the link.
  maxCaptionLength: 1024,
  imageMimeTypes: ["image/jpeg", "image/png"],
  // Telegram fetches a photo by URL up to 5 MB.
  maxImageBytes: 5 * 1024 * 1024
};

export const TELEGRAM_ERROR_CODES = [
  "TG_TOKEN_INVALID",
  "TG_ADMIN_RIGHTS_MISSING",
  "TG_RATE_LIMITED",
  "TG_RIGHTS_CHECK_UNAVAILABLE",
  "TG_CONTENT_REJECTED",
  "TG_MEDIA_REJECTED",
  "TG_REQUEST_REJECTED",
  "TG_CHAT_MIGRATED",
  "TG_UPSTREAM_UNKNOWN",
  "TG_RESPONSE_UNREADABLE",
  "TG_NETWORK_NOT_SENT",
  "TG_ANSWER_LOST",
  "TG_CHAT_ID_INVALID",
  "TG_MEDIA_INVALID",
  "TG_VARIANT_UNSUPPORTED"
] as const;

export type TelegramErrorCode = (typeof TELEGRAM_ERROR_CODES)[number];

/** `ssrfSafeFetch` refusals that mean the request never left this process. */
const NOT_SENT_REASONS: ReadonlySet<string> = new Set([
  "invalid_url",
  "scheme_not_allowed",
  "credentials_in_url",
  "dns_resolution_failed",
  "blocked_address"
]);

const MEDIA_FAILURE =
  /wrong file identifier|failed to get http url content|wrong type of the web page content|wrong remote file|image_process_failed|photo_invalid_dimensions|photo_save_file_invalid|wrong file_id/;
const CONTENT_FAILURE =
  /message is too long|caption is too long|message text is empty|text must be non-empty|can't parse entities/;

/**
 * Turns one sendMessage/sendPhoto answer into an outcome. Pure: the HTTP
 * status, the parsed envelope, and the chat the post was addressed to.
 */
export function classifySendResponse(
  parsed: ReturnType<typeof parseBotApiEnvelope>,
  channelId: string
): SocialPublishOutcome {
  if (parsed.kind === "ok") {
    const result =
      parsed.result && typeof parsed.result === "object"
        ? (parsed.result as { message_id?: unknown })
        : {};
    const messageId =
      typeof result.message_id === "number" &&
      Number.isSafeInteger(result.message_id) &&
      result.message_id > 0
        ? String(result.message_id)
        : null;

    if (messageId !== null && TELEGRAM_MESSAGE_ID.test(messageId)) {
      return channelId.startsWith("@")
        ? {
            outcome: "published",
            externalPostId: messageId,
            externalPostUrl: `https://t.me/${channelId.slice(1)}/${messageId}`
          }
        : { outcome: "published", externalPostId: messageId };
    }

    // ok: true without an identifiable message: the post may exist.
    return { outcome: "unknown", errorCode: "TG_RESPONSE_UNREADABLE" };
  }

  const { httpStatus } = parsed;

  // A 2xx that was not a readable envelope: the post may exist.
  if (httpStatus >= 200 && httpStatus < 300) {
    return { outcome: "unknown", errorCode: "TG_RESPONSE_UNREADABLE" };
  }

  if (httpStatus === 429) {
    return parsed.retryAfterSeconds === null
      ? { outcome: "rate_limited", errorCode: "TG_RATE_LIMITED" }
      : {
          outcome: "rate_limited",
          errorCode: "TG_RATE_LIMITED",
          retryAfterSeconds: parsed.retryAfterSeconds
        };
  }

  if (httpStatus === 401 || httpStatus === 404) {
    return { outcome: "needs_reauth", errorCode: "TG_TOKEN_INVALID" };
  }

  if (httpStatus === 403) {
    return { outcome: "needs_reauth", errorCode: "TG_ADMIN_RIGHTS_MISSING" };
  }

  if (httpStatus === 400) {
    const description = parsed.description.toLowerCase();

    if (parsed.migrated) {
      return { outcome: "rejected", errorCode: "TG_CHAT_MIGRATED" };
    }

    if (description.includes("chat not found")) {
      return { outcome: "needs_reauth", errorCode: "TG_ADMIN_RIGHTS_MISSING" };
    }

    if (MEDIA_FAILURE.test(description)) {
      return { outcome: "rejected", errorCode: "TG_MEDIA_REJECTED" };
    }

    if (CONTENT_FAILURE.test(description)) {
      return { outcome: "rejected", errorCode: "TG_CONTENT_REJECTED" };
    }

    return { outcome: "rejected", errorCode: "TG_REQUEST_REJECTED" };
  }

  // A gateway or a proxy 5xx says nothing about whether the post was created:
  // never a blind retry.
  if (httpStatus >= 500) {
    return { outcome: "unknown", errorCode: "TG_UPSTREAM_UNKNOWN" };
  }

  return { outcome: "rejected", errorCode: "TG_REQUEST_REJECTED" };
}

export function createTelegramChannelAdapter(): SocialPublishAdapter {
  return {
    provider: "telegram",
    capabilities: TELEGRAM_CAPABILITIES,
    errorCodes: TELEGRAM_ERROR_CODES,
    supportsIdempotencyKey: false,
    externalPostIdPattern: TELEGRAM_MESSAGE_ID,
    postUrlHosts: ["t.me"],

    async publish(
      request: SocialPublishRequest
    ): Promise<SocialPublishOutcome> {
      // The channel id comes from the account record; it is still checked,
      // because it is sent as `chat_id`. A bot account (or a group) is never a
      // destination.
      if (
        request.accountKind !== "channel" ||
        !TELEGRAM_CHANNEL_ID.test(request.externalId)
      ) {
        return { outcome: "rejected", errorCode: "TG_CHAT_ID_INVALID" };
      }

      const { content } = request;
      const text =
        content.linkUrl === null
          ? content.caption
          : `${content.caption}\n${content.linkUrl}`;
      let method: "sendMessage" | "sendPhoto";
      let body: Record<string, unknown>;

      if (content.variant === "text" && content.media === null) {
        method = "sendMessage";
        body = { chat_id: request.externalId, text };
      } else if (content.variant === "image" && content.media !== null) {
        const media = content.media;

        // Re-checked here although enqueue checked it: the snapshot is what
        // Telegram will fetch, so only a plain https URL of an accepted type
        // and size is ever handed over.
        if (
          !isSafeLinkUrl(media.publicUrl) ||
          !TELEGRAM_CAPABILITIES.imageMimeTypes.includes(media.mimeType) ||
          !Number.isInteger(media.sizeBytes) ||
          media.sizeBytes <= 0 ||
          media.sizeBytes > TELEGRAM_CAPABILITIES.maxImageBytes
        ) {
          return { outcome: "rejected", errorCode: "TG_MEDIA_INVALID" };
        }

        method = "sendPhoto";
        body = {
          chat_id: request.externalId,
          photo: media.publicUrl,
          caption: text
        };
      } else {
        return { outcome: "rejected", errorCode: "TG_VARIANT_UNSUPPORTED" };
      }

      if (text.length > TELEGRAM_CAPABILITIES.maxCaptionLength) {
        return { outcome: "rejected", errorCode: "TG_CONTENT_REJECTED" };
      }

      // Rights at delivery (ADR-0152 TG9): a bot that lost its right since the
      // channel was verified must not post. A READ, so a failure to ask proves
      // nothing was posted (see the module note on why it is `rate_limited`).
      const rights = await checkBotMembership(
        request.http,
        request.credential,
        request.externalId
      );

      if (rights.kind === "unavailable") {
        return {
          outcome: "rate_limited",
          errorCode: "TG_RIGHTS_CHECK_UNAVAILABLE",
          retryAfterSeconds: rights.retryAfterSeconds
        };
      }

      if (rights.verdict === "TOKEN_REJECTED") {
        return { outcome: "needs_reauth", errorCode: "TG_TOKEN_INVALID" };
      }

      if (rights.verdict !== "OK") {
        return {
          outcome: "needs_reauth",
          errorCode: "TG_ADMIN_RIGHTS_MISSING"
        };
      }

      const url = buildBotApiUrl(request.credential, method);

      if (url === null) {
        return { outcome: "needs_reauth", errorCode: "TG_TOKEN_INVALID" };
      }

      const result = await request.http(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });

      if (!result.ok) {
        return NOT_SENT_REASONS.has(result.reason)
          ? { outcome: "retryable", errorCode: "TG_NETWORK_NOT_SENT" }
          : { outcome: "unknown", errorCode: "TG_ANSWER_LOST" };
      }

      let parsed: ReturnType<typeof parseBotApiEnvelope>;

      try {
        parsed = parseBotApiEnvelope(
          result.response.status,
          await result.response.text(),
          (description) => redactBotApiText(description, request.credential)
        );
      } catch {
        // The body could not be read: the request was sent and answered.
        return { outcome: "unknown", errorCode: "TG_ANSWER_LOST" };
      }

      return classifySendResponse(parsed, request.externalId);
    }
  };
}

/** The process-wide instance the registry returns while the connector is switched on. */
export const telegramChannelAdapter = createTelegramChannelAdapter();
