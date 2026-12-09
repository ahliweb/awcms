/**
 * What an SSO-provisioned profile is CALLED (Issue #1901).
 *
 * JIT provisioning used to write the login email as the profile's
 * `display_name`. That column is the one the directory screens render and
 * search (`/admin/profiles` runs an ILIKE over it), while the login identifier
 * is masked everywhere else on purpose, so every JIT user showed up in the
 * clear, and substring-searchable, under a name nobody chose.
 *
 * The rule here is: the IdP's own name claim if it is usable, otherwise a
 * neutral placeholder, and NEVER anything shaped like an address.
 *
 * ## Why a claim is refused rather than cleaned
 *
 * The claims arrive in an ID token whose signature, issuer, audience and nonce
 * have already been verified, so they are authentic. They are not
 * well-formed: the IdP owner (or the user, at an IdP that lets them edit it)
 * picks the bytes. The value is stored and later rendered to operators, so it
 * is held to the same shape as a name typed into the self-service form:
 * non-empty after trimming, at most {@link SSO_DISPLAY_NAME_MAX_LENGTH}
 * characters, and no control or bidirectional-override characters (a
 * right-to-left override inside a name reorders everything rendered after it).
 *
 * A value containing `@` is refused outright. Several IdPs fall back to the
 * address when a user has no name set, which is the exact leak this fixes, and
 * a real name with an `@` in it is rare enough that failing closed to the
 * placeholder costs nothing the user cannot fix with one self-service rename.
 */

/** Same ceiling as the self-service rename (`/api/v1/auth/profile`). */
export const SSO_DISPLAY_NAME_MAX_LENGTH = 200;

/**
 * Stored when the IdP gave no usable name. One shared constant on purpose: any
 * per-user suffix would have to come from something about the person (the
 * address, the IdP subject), which is what this exists to keep out of the
 * directory. The person renames themselves from their profile.
 */
export const SSO_PLACEHOLDER_DISPLAY_NAME = "SSO user";

/** Cut before normalising so a hostile claim cannot make the regexes below scan megabytes. */
const MAX_RAW_CLAIM_LENGTH = 1024;

// Characters that render as nothing (or reorder what follows) and so let a name
// LOOK empty or look like something it is not:
//
// - every format character (`\p{Cf}`: bidirectional controls, the zero-width
//   space, word joiner, soft hyphen, the BOM, language tags U+E0000-E007F ...)
//   EXCEPT U+200C/U+200D, the non-joiner and joiner, which Persian and Indic
//   names need;
// - the combining grapheme joiner U+034F (a mark, not a format character);
// - the Hangul fillers U+115F, U+1160, U+3164, U+FFA0, which are LETTERS to
//   Unicode yet draw as blank.
const INVISIBLE_CHARACTERS =
  /(?![\u200C\u200D])\p{Cf}|[\u034F\u115F\u1160\u3164\uFFA0]/gu;

/** A name must show at least one letter or digit; punctuation-only is not a name. */
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Returns the claim as a safe single-line name, or `null` when it is not usable. */
export function normalizeIdpNameClaim(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const cleaned = value
    .slice(0, MAX_RAW_CLAIM_LENGTH)
    .normalize("NFC")
    // Control characters become a space (a newline between two words must not
    // glue them together), then invisibles are dropped, then runs collapse.
    .replace(/\p{Cc}/gu, " ")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(/\s+/gu, " ")
    .trim();

  if (cleaned.length === 0) {
    return null;
  }

  // Checked on a compatibility-folded COPY (the stored value stays NFC): the
  // fullwidth commercial at U+FF20 and the small one U+FE6B fold to "@", and a
  // name carrying one is an address in disguise as much as a plain "@" is.
  if (cleaned.normalize("NFKC").includes("@")) {
    return null;
  }

  if (!HAS_LETTER_OR_DIGIT.test(cleaned)) {
    return null;
  }

  if ([...cleaned].length > SSO_DISPLAY_NAME_MAX_LENGTH) {
    return null;
  }

  return cleaned;
}

/**
 * The same rule for a name a person types into the self-service rename
 * (`PATCH /api/v1/auth/profile`, Issue #1908). The rename used to trim and
 * measure only, so a user could type their address, an invisible string or a
 * fullwidth-`@` lookalike straight back into the column #1901 keeps clean.
 * Returns the stored form (control characters and invisibles removed, runs of
 * white space collapsed) or `null` when the value is not a usable name; there
 * is no placeholder here, because a person who typed something unusable can
 * simply be told so.
 */
export const normalizeOwnDisplayName: (value: unknown) => string | null =
  normalizeIdpNameClaim;

export type IdpNameClaims = {
  name?: unknown;
  givenName?: unknown;
  familyName?: unknown;
};

/** The display name for a profile being created from an ID token. Never returns anything containing `@`. */
export function resolveSsoDisplayName(
  claims: IdpNameClaims | undefined
): string {
  if (!claims) {
    return SSO_PLACEHOLDER_DISPLAY_NAME;
  }

  const full = normalizeIdpNameClaim(claims.name);

  if (full) {
    return full;
  }

  const parts = [claims.givenName, claims.familyName]
    .map((part) => normalizeIdpNameClaim(part))
    .filter((part): part is string => part !== null);

  // Re-normalised as a whole: two names that are each within the ceiling can
  // exceed it together.
  const joined =
    parts.length > 0 ? normalizeIdpNameClaim(parts.join(" ")) : null;

  return joined ?? SSO_PLACEHOLDER_DISPLAY_NAME;
}
