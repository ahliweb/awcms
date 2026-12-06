/**
 * The Bot API calls that read a bot's rights on a channel (Issue #1157,
 * ADR-0152 E3): `getChat` and `getChatMember`, through the shared URL builder
 * (`_shared/telegram-bot-api.ts`) and a caller-supplied `SocialPublishHttp`
 * (`ssrfSafeFetch` under a timeout, no redirect). The token never leaves this
 * file: the URL is built here, handed to the transport and dropped; what comes
 * back is a closed verdict or `unavailable`.
 *
 * Both calls are READS. A failure to ask therefore proves only that nothing was
 * changed on Telegram, which is why `unavailable` is a distinct, retryable
 * answer and never a verdict (a verdict degrades an account; an outage must
 * not).
 */
import {
  buildBotApiUrl,
  parseBotApiEnvelope,
  redactBotApiText,
  type BotApiMethod
} from "../../_shared/telegram-bot-api";
import {
  botUserIdOfToken,
  classifyChat,
  classifyChatMember,
  type ChannelRightsVerdict
} from "../domain/telegram-channel-rights";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";

/** The wait suggested when Telegram does not say how long to back off. */
export const RIGHTS_CHECK_DEFAULT_RETRY_SECONDS = 60;

export type RightsCheckResult =
  | { kind: "verdict"; verdict: ChannelRightsVerdict }
  /** Telegram could not be asked (outage, throttling, a lost answer): try again later, change nothing. */
  | { kind: "unavailable"; retryAfterSeconds: number };

type CallResult =
  | { kind: "ok"; result: unknown }
  | { kind: "verdict"; verdict: ChannelRightsVerdict }
  | { kind: "unavailable"; retryAfterSeconds: number };

async function callRead(
  http: SocialPublishHttp,
  token: string,
  method: BotApiMethod,
  body: Record<string, unknown>
): Promise<CallResult> {
  const url = buildBotApiUrl(token, method);

  // A token that is not shaped like one is a rejected credential, and no URL
  // was ever built.
  if (url === null) return { kind: "verdict", verdict: "TOKEN_REJECTED" };

  const sent = await http(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  if (!sent.ok) {
    return {
      kind: "unavailable",
      retryAfterSeconds: RIGHTS_CHECK_DEFAULT_RETRY_SECONDS
    };
  }

  let parsed;

  try {
    parsed = parseBotApiEnvelope(
      sent.response.status,
      await sent.response.text(),
      (text) => redactBotApiText(text, token)
    );
  } catch {
    return {
      kind: "unavailable",
      retryAfterSeconds: RIGHTS_CHECK_DEFAULT_RETRY_SECONDS
    };
  }

  if (parsed.kind === "ok") return parsed;

  if (parsed.httpStatus === 429) {
    return {
      kind: "unavailable",
      retryAfterSeconds:
        parsed.retryAfterSeconds ?? RIGHTS_CHECK_DEFAULT_RETRY_SECONDS
    };
  }

  if (parsed.httpStatus === 401 || parsed.httpStatus === 404) {
    return { kind: "verdict", verdict: "TOKEN_REJECTED" };
  }

  // 400 ("chat not found", "user not found") and 403 ("bot is not a member of
  // the channel chat", "bot was kicked"): Telegram will not let this bot see
  // the chat.
  if (parsed.httpStatus === 400 || parsed.httpStatus === 403) {
    return { kind: "verdict", verdict: "CHAT_UNREACHABLE" };
  }

  return {
    kind: "unavailable",
    retryAfterSeconds: RIGHTS_CHECK_DEFAULT_RETRY_SECONDS
  };
}

/**
 * The bot's membership of the chat only (`getChatMember`): the check the
 * adapter makes right before it posts ("rights are re-verified before
 * scheduling and at delivery", ADR-0152 section 3).
 */
export async function checkBotMembership(
  http: SocialPublishHttp,
  token: string,
  channelId: string
): Promise<RightsCheckResult> {
  const botId = botUserIdOfToken(token);

  if (botId === null) return { kind: "verdict", verdict: "TOKEN_REJECTED" };

  const member = await callRead(http, token, "getChatMember", {
    chat_id: channelId,
    user_id: botId
  });

  if (member.kind !== "ok") return member;

  return { kind: "verdict", verdict: classifyChatMember(member.result) };
}

/**
 * The full verification (`getChat` then `getChatMember`): the chat is a
 * channel, resolves to the id the account names, and the bot may post to it.
 * Run by the verification pass before a channel account may be used.
 */
export async function verifyChannelRights(
  http: SocialPublishHttp,
  token: string,
  channelId: string
): Promise<RightsCheckResult> {
  if (botUserIdOfToken(token) === null) {
    return { kind: "verdict", verdict: "TOKEN_REJECTED" };
  }

  const chat = await callRead(http, token, "getChat", { chat_id: channelId });

  if (chat.kind === "unavailable" || chat.kind === "verdict") return chat;

  const chatVerdict = classifyChat(chat.result, channelId);

  if (chatVerdict !== "OK") return { kind: "verdict", verdict: chatVerdict };

  return checkBotMembership(http, token, channelId);
}
