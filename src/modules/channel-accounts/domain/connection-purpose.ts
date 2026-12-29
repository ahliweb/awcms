/**
 * What a provider connection was authorized FOR (Issue #2358, ADR-0205).
 *
 * A connection has ONE purpose, chosen when the person starts the authorization
 * and never changed (sql/1110):
 *
 * - `publishing`: posts content. The only purpose that existed before, and the
 *   default everywhere.
 * - `conversation`: reads and answers direct messages and comments.
 *
 * The purpose decides which database role may read the token. The scopes the
 * person granted decide, on a conversation connection, which capability the
 * account may use: declining one permission costs only that permission.
 *
 * Pure: no I/O, no secret.
 */
import type { ChannelCapability } from "./provider-matrix";

export const CONNECTION_PURPOSES = ["publishing", "conversation"] as const;

export type ConnectionPurpose = (typeof CONNECTION_PURPOSES)[number];

export function isConnectionPurpose(
  value: unknown
): value is ConnectionPurpose {
  return (CONNECTION_PURPOSES as readonly unknown[]).includes(value);
}

/** The six social providers whose tokens `awcms_social_token` manages (sql/479). */
export const SOCIAL_TOKEN_PROVIDERS = [
  "facebook",
  "instagram",
  "threads",
  "tiktok",
  "youtube",
  "linkedin"
] as const;

export function isSocialTokenProvider(provider: string): boolean {
  return (SOCIAL_TOKEN_PROVIDERS as readonly string[]).includes(provider);
}

/** The capabilities that read or answer people. */
const CONVERSATION_CAPABILITIES: readonly ChannelCapability[] = [
  "reply",
  "dm",
  "inbound",
  "comments"
];

export function isConversationCapability(
  capability: ChannelCapability
): boolean {
  return CONVERSATION_CAPABILITIES.includes(capability);
}

const FACEBOOK_MESSAGES = ["pages_messaging", "pages_manage_metadata"] as const;
const FACEBOOK_COMMENTS = [
  "pages_manage_engagement",
  "pages_read_user_content"
] as const;
const INSTAGRAM_MESSAGES = ["instagram_business_manage_messages"] as const;
const INSTAGRAM_COMMENTS = ["instagram_business_manage_comments"] as const;
const YOUTUBE_COMMENTS = [
  "https://www.googleapis.com/auth/youtube.force-ssl"
] as const;

type ScopeSets = readonly (readonly string[])[];

/**
 * The scopes a conversation capability needs, per provider: ONE complete set of
 * the listed ones. Reviewed text, one entry per provider whose official pages
 * were read. TikTok, Threads and LinkedIn are absent on purpose: their pages are
 * not read (or offer nothing), so no capability of a conversation connection of
 * theirs can be used until the pull request that admits them adds the entry.
 */
export const CONVERSATION_CAPABILITY_SCOPES: Readonly<
  Record<string, Readonly<Partial<Record<ChannelCapability, ScopeSets>>>>
> = {
  instagram: {
    dm: [INSTAGRAM_MESSAGES],
    comments: [INSTAGRAM_COMMENTS],
    reply: [INSTAGRAM_MESSAGES, INSTAGRAM_COMMENTS],
    inbound: [INSTAGRAM_MESSAGES, INSTAGRAM_COMMENTS]
  },
  facebook: {
    dm: [FACEBOOK_MESSAGES],
    comments: [FACEBOOK_COMMENTS],
    reply: [FACEBOOK_MESSAGES, FACEBOOK_COMMENTS],
    inbound: [FACEBOOK_MESSAGES, FACEBOOK_COMMENTS]
  },
  youtube: {
    comments: [YOUTUBE_COMMENTS],
    reply: [YOUTUBE_COMMENTS]
  }
};

function scopeTableOf(
  provider: string
): Readonly<Partial<Record<ChannelCapability, ScopeSets>>> | null {
  return Object.hasOwn(CONVERSATION_CAPABILITY_SCOPES, provider)
    ? CONVERSATION_CAPABILITY_SCOPES[provider]!
    : null;
}

/** Every scope that gives access to messages or comments of `provider`. */
export function conversationScopesOf(provider: string): string[] {
  const table = scopeTableOf(provider);

  return table ? [...new Set(Object.values(table).flat(2))].sort() : [];
}

/** Whether `grantedScopes` hold every scope of one set of the capability. */
export function conversationCapabilityCovered(
  provider: string,
  capability: ChannelCapability,
  grantedScopes: readonly string[]
): boolean {
  const table = scopeTableOf(provider);
  const sets =
    table && Object.hasOwn(table, capability) ? table[capability]! : [];

  return sets.some((set) =>
    set.every((scope) => grantedScopes.includes(scope))
  );
}

/**
 * Whether a connection of this purpose may serve the capability at all. A
 * publishing connection serves no capability that reads or answers people, also
 * for a provider without a reviewed scope list. A provider outside the social
 * ones has no purpose and is not judged here.
 * Fail-closed: a purpose or a scope list that was not read is a refusal.
 */
export function connectionServesCapability(input: {
  provider: string;
  capability: ChannelCapability;
  purpose: ConnectionPurpose | null;
  grantedScopes: readonly string[] | null;
}): boolean {
  const { provider, capability, purpose, grantedScopes } = input;

  if (!isSocialTokenProvider(provider)) return true;

  if (purpose === "conversation") {
    return (
      grantedScopes !== null &&
      conversationCapabilityCovered(provider, capability, grantedScopes)
    );
  }

  return purpose === "publishing" && !isConversationCapability(capability);
}

/**
 * Whether the provider reported authority nobody asked for that this grant must
 * not hold. The TOKEN carries every scope the provider reports, whatever this
 * deployment records, so trimming the list hides such a scope and does not
 * remove it:
 *
 * - `conversation`: any scope outside the request.
 * - `publishing`: a scope outside the request that reads or answers people.
 *   Other extra scopes (a permission granted to the same app earlier) are
 *   trimmed from the record as before: ending those grants would break
 *   connections that work today.
 */
export function holdsUnrequestedAuthority(
  provider: string,
  purpose: ConnectionPurpose,
  requestedScopes: readonly string[],
  reportedScopes: readonly string[]
): boolean {
  const extra = reportedScopes.filter(
    (scope) => !requestedScopes.includes(scope)
  );

  if (purpose === "conversation") return extra.length > 0;

  const conversation = conversationScopesOf(provider);

  return extra.some((scope) => conversation.includes(scope));
}

/**
 * TikTok authorizes the two purposes as two different account types: posting is
 * for a creator account, messages and comments are for a business account. No
 * other provider ties the kind to the purpose.
 */
export function purposeAdmitsAccountKind(
  provider: string,
  purpose: ConnectionPurpose,
  accountKind: string
): boolean {
  if (provider !== "tiktok") return true;

  return (
    accountKind ===
    (purpose === "conversation" ? "business_account" : "creator_account")
  );
}

/**
 * `status_reason` of an account whose conversation grant ended. Written by the
 * database alone (the trigger of sql/1111); the screens read it.
 */
export const AUTHORIZATION_ENDED_REASON = "AUTHORIZATION_ENDED";
