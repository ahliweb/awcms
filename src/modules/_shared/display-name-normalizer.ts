/**
 * The ONE display-name normaliser (Issue #1922; born as the SSO rule of
 * Issue #1901, shared by #1908).
 *
 * Pure and dependency-free on purpose, so any module can write a person's name
 * through it without importing another module (profile-identity may not import
 * identity-access). `identity-access/domain/sso-display-name.ts` re-exports it
 * under the names older callers use.
 *
 * Writers of a display name: JIT SSO, delegated access, the self-service
 * rename, the administrative profile edit and the invitation name. The PUBLIC
 * byline (ADR-0109) shares the invisible-character rule and the address check
 * but deliberately allows a leading handle such as `@budi`; see
 * `identity-access/application/own-byline.ts`.
 */

/** Same ceiling as the self-service rename (`/api/v1/auth/profile`). */
export const SSO_DISPLAY_NAME_MAX_LENGTH = 200;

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
export const INVISIBLE_CHARACTERS =
  /(?![\u200C\u200D])\p{Cf}|[\u034F\u115F\u1160\u3164\uFFA0]/gu;

/** A name must show at least one letter or digit; punctuation-only is not a name. */
export const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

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

/**
 * True when the value, after compatibility folding (so the fullwidth and small
 * commercial-at lookalikes count), contains something shaped like an address:
 * a non-empty local part, `@`, then a dotted domain. A handle such as `@budi`
 * has no local part and is NOT address-shaped.
 */
export function looksLikeEmailAddress(value: string): boolean {
  return /[^\s@]@[^\s@]+\.[^\s@]+/u.test(value.normalize("NFKC"));
}
