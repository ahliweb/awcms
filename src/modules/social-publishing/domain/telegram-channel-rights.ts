/**
 * What it means for a bot to be allowed to post to a Telegram channel (Issue
 * #1157, ADR-0152 E3 and TG9). Pure: no I/O, no secret.
 *
 * ## The rule
 *
 * A bot may post to a channel only while Telegram says, for that bot and that
 * chat, that the chat IS a channel and the bot is an `administrator` of it with
 * `can_post_messages`. Both halves are read from the Bot API
 * (`getChat`, `getChatMember`), never from a request or from stored data, and
 * the answer is CLOSED to the seven verdicts below. A rights change on
 * Telegram's side is therefore felt at the next check: the verification pass
 * before the channel can be scheduled, and the adapter's own check right before
 * every post.
 *
 * Verdicts are the vocabulary of the SECURITY DEFINER function
 * `awcms_social_report_telegram_channel_check` (`sql/570`), which is the only
 * way the dispatcher's role records one, and of the health reason codes it
 * writes (`TG_RIGHTS_<verdict>`).
 */

/**
 * A telegram `channel` external id: `-100<digits>` or `@username`. Never a bare
 * integer (that is a bot id). Mirrors `externalIdShapeOk('telegram', 'channel')`
 * of `channel_accounts`; a test holds the two equal.
 */
export const TELEGRAM_CHANNEL_ID =
  /^(-100[0-9]{5,16}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

/** A Telegram message id: a positive integer, at most 16 digits. */
export const TELEGRAM_MESSAGE_ID = /^[1-9][0-9]{0,15}$/;

export const CHANNEL_RIGHTS_VERDICTS = [
  /** A channel, and the bot is an administrator with `can_post_messages`. */
  "OK",
  /** The bot is not an administrator (member, restricted, left, kicked). */
  "NOT_ADMIN",
  /** An administrator that lacks `can_post_messages`. */
  "RIGHT_MISSING",
  /** Telegram cannot find the chat, or refuses the bot access to it. */
  "CHAT_UNREACHABLE",
  /** The chat exists but is a group, supergroup or private chat. Groups are a separate, later scope (ADR-0152). */
  "NOT_A_CHANNEL",
  /** Telegram rejected the bot token. */
  "TOKEN_REJECTED",
  /** A numeric id the account names is not the id Telegram resolved the chat to. */
  "ID_MISMATCH"
] as const;

export type ChannelRightsVerdict = (typeof CHANNEL_RIGHTS_VERDICTS)[number];

export function isChannelRightsVerdict(
  value: unknown
): value is ChannelRightsVerdict {
  return (
    typeof value === "string" &&
    (CHANNEL_RIGHTS_VERDICTS as readonly string[]).includes(value)
  );
}

/** The health reason code the database records for a verdict other than `OK`. */
export function rightsReasonCode(verdict: ChannelRightsVerdict): string {
  return `TG_RIGHTS_${verdict}`;
}

/**
 * The `getChatMember` result for the bot. Strict: only `administrator` counts
 * (a bot cannot be a channel's `creator`, so a `creator` answer is not trusted),
 * and `can_post_messages` must be exactly `true`; a missing field is a missing
 * right, never an assumed one.
 */
export function classifyChatMember(
  member: unknown
): "OK" | "NOT_ADMIN" | "RIGHT_MISSING" {
  if (typeof member !== "object" || member === null) return "NOT_ADMIN";

  const record = member as { status?: unknown; can_post_messages?: unknown };

  if (record.status !== "administrator") return "NOT_ADMIN";

  return record.can_post_messages === true ? "OK" : "RIGHT_MISSING";
}

/**
 * The `getChat` result: the chat must be a channel, and when the account names
 * a numeric id, Telegram must have resolved the chat to exactly that id.
 */
export function classifyChat(
  chat: unknown,
  externalId: string
): "OK" | "NOT_A_CHANNEL" | "ID_MISMATCH" {
  if (typeof chat !== "object" || chat === null) return "NOT_A_CHANNEL";

  const record = chat as { type?: unknown; id?: unknown };

  if (record.type !== "channel") return "NOT_A_CHANNEL";

  if (
    !externalId.startsWith("@") &&
    !(typeof record.id === "number" && String(record.id) === externalId)
  ) {
    return "ID_MISMATCH";
  }

  return "OK";
}

/** The numeric bot id a token begins with, as a safe integer, or `null`. */
export function botUserIdOfToken(token: string): number | null {
  const separator = token.indexOf(":");

  if (separator < 1) return null;

  const id = Number(token.slice(0, separator));

  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
