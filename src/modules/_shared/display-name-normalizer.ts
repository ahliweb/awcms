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

/**
 * A raw value longer than this is REFUSED, not cut. Cutting (the first
 * version did `slice(0, 1024)`) can split a surrogate pair and silently drops
 * whatever followed, so `"Budi" + 1100 spaces + "@x.io"` was accepted as
 * `"Budi"`. For an IdP claim (#1901) a refusal means `null`, which the caller
 * turns into the placeholder name. Also bounds what the regexes below scan.
 */
export const MAX_RAW_NAME_LENGTH = 1024;

// Characters that render as nothing (or reorder what follows) and so let a name
// LOOK empty or look like something it is not:
//
// - every format character (`\p{Cf}`: bidirectional controls, the zero-width
//   space, word joiner, soft hyphen, the BOM, language tags U+E0000-E007F ...)
//   EXCEPT U+200C/U+200D, the non-joiner and joiner, which Persian and Indic
//   names need;
// - the combining grapheme joiner U+034F (a mark, not a format character);
// - the Hangul fillers U+115F, U+1160, U+3164, U+FFA0, which are LETTERS to
//   Unicode yet draw as blank;
// - U+2800 BRAILLE PATTERN BLANK, a symbol that draws as blank.
//
// Module-private and global: a `g` regex is stateful under `.test()`, so only
// the functions below touch it.
const INVISIBLE_CHARACTERS =
  /(?![\u200C\u200D])\p{Cf}|[\u034F\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** The value with every invisible character (see above) removed. */
export function stripInvisibleCharacters(value: string): string {
  return value.replace(INVISIBLE_CHARACTERS, "");
}

/**
 * At least one character that actually DRAWS something: not white space, not a
 * format or control character, and not a combining mark (a lone variation
 * selector or Khmer inherent vowel is a mark and shows nothing on its own).
 * ZWJ/ZWNJ and variation selectors are NOT stripped from a name (scripts,
 * emoji sequences and CJK variation sequences need them); a name merely has to
 * contain a visible base character as well. Pure symbols such as `@@@` count.
 */
const VISIBLE_BASE_CHARACTER =
  /[^\s\p{Cf}\p{Cc}\p{Mn}\p{Me}\u2800\u034F\u115F\u1160\u3164\uFFA0]/u;

export function hasVisibleBaseCharacter(value: string): boolean {
  return VISIBLE_BASE_CHARACTER.test(value);
}

/** A name must show at least one letter or digit; punctuation-only is not a name. */
export const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * The cleaning every name writer shares: refuse an over-long raw value, turn
 * control characters into a space, drop invisible characters, collapse runs of
 * white space, trim. Returns the cleaned text (possibly empty), or `null` when
 * the raw value is not a string or is longer than MAX_RAW_NAME_LENGTH.
 */
function cleanNameText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  if (value.length > MAX_RAW_NAME_LENGTH) {
    return null;
  }

  return stripInvisibleCharacters(
    value
      .normalize("NFC")
      // Control characters become a space (a newline between two words must not
      // glue them together), then invisibles are dropped, then runs collapse.
      .replace(/\p{Cc}/gu, " ")
  )
    .replace(/\s+/gu, " ")
    .trim();
}

/** Returns the claim as a safe single-line name, or `null` when it is not usable. */
export function normalizeIdpNameClaim(value: unknown): string | null {
  const cleaned = cleanNameText(value);

  if (cleaned === null || cleaned.length === 0) {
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
 * a local-part character IMMEDIATELY before `@`, then a domain with a dot in
 * it. A handle (`@budi`, `@budi.id`, `Budi (@budi.bsky.social)`) has no
 * local-part character right before the `@` and is NOT address-shaped. The
 * ideographic full stop U+3002 and its halfwidth form U+FF61 (which NFKC leaves
 * alone) separate domain labels like a dot, so they count as one.
 *
 * Deliberately NOT caught: disguised spellings (`nama (at) domain`,
 * `nama @ domain.tld`) and a domain without a dot. The owner's policy is "an
 * address-shaped value", not "anything that could lead to an address".
 */
export function looksLikeEmailAddress(value: string): boolean {
  return /[\p{L}\p{N}._%+-]@[^\s@]+[.\u3002\uFF0E\uFF61][^\s@]+/u.test(
    value.normalize("NFKC")
  );
}

/**
 * The rule for a name that may legitimately carry an `@` (Issue #1940, owner
 * decision of 2026-12-10): a legal name of an organisation, the name of the
 * operator a tenant is bootstrapped with. It is the display-name rule with ONE
 * difference: instead of refusing every `@`, it refuses only a value SHAPED
 * like an address (`looksLikeEmailAddress`, the test the public byline of
 * #1922 uses), so a brand such as `Kopi @ Corner` or `Warung @Bu Rina` stays.
 *
 * Returns the stored form (control characters and invisibles removed, runs of
 * white space collapsed, NFC) or `null` when the value is not usable: not a
 * string, longer than `maxLength` code points, nothing visible left after
 * cleaning, or address-shaped. The caller turns `null` into a 400 that does
 * NOT repeat the value.
 */
export function normalizeNameAllowingAt(
  value: unknown,
  maxLength: number = SSO_DISPLAY_NAME_MAX_LENGTH
): string | null {
  const cleaned = cleanNameText(value);

  if (cleaned === null || !hasVisibleBaseCharacter(cleaned)) {
    return null;
  }

  if ([...cleaned].length > maxLength) {
    return null;
  }

  if (looksLikeEmailAddress(cleaned)) {
    return null;
  }

  return cleaned;
}
