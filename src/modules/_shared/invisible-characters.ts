/**
 * Rejection of control and invisible format characters in free text
 * (input validation standard §3.6, DL-191).
 *
 * This is the REJECTING counterpart of `stripInvisibleCharacters` in
 * `display-name-normalizer.ts`. The two differ on purpose: a display name is
 * cleaned because an identity provider sends it and the writer cannot fix it;
 * authored body text is refused, because silently removing characters from
 * what an editor typed changes the document without telling the editor. The
 * standard's one sanctioned removal, paste with a visible notice (§7.8), is NOT
 * implemented anywhere yet: pasted invisible characters are refused here at
 * save time like any other (known gap, recorded in ADR-0100's addendum).
 *
 * Pure module: no database, no config, no I/O. The result carries a stable
 * code and the code-point index, and NEVER the offending value (standard §4.7).
 */

export const INVISIBLE_CHARACTER_ERROR_CODE = "invisible_character";

export type InvisibleCharacterFinding = {
  code: typeof INVISIBLE_CHARACTER_ERROR_CODE;
  /** Code-point index (not UTF-16 index) of the first offending character. */
  position: number;
};

export type InvisibleCharacterOptions = {
  /**
   * Multi-line text keeps tab and `\n`; single-line fields refuse both.
   * Carriage return is refused in both: the standard allows "tab and newline"
   * only, and a stored `\r` is a classic log/header-splitting ingredient.
   */
  multiline: boolean;
};

// The §3.6 set, as code points:
// - C0 and C1 controls (tab and `\n` re-allowed per field kind below);
// - bidirectional marks U+202A..U+202E and U+2066..U+2069;
// - zero-width U+200B, U+200C and the BOM/ZWNBSP U+FEFF;
// - U+200D (ZWJ) unless it is part of an emoji ZWJ sequence.
//
// U+200C is rejected too, as the standard states. That affects Persian and
// some Indic text typed with a zero-width non-joiner; the standard accepts
// that cost for free text and a repository that needs it records a divergence.
const FORBIDDEN =
  /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200B\u200C\uFEFF]/u;

const EXTENDED_PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const EMOJI_MODIFIER_OR_VS = /^[\uFE0F\u{1F3FB}-\u{1F3FF}]$/u;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const ZWJ = 0x200d;

/** A ZWJ is legitimate only between two emoji (an optional VS16 or skin tone may follow the first). */
function isLegitimateZwj(points: string[], index: number): boolean {
  const at = (position: number): string => points[position] ?? "";
  let before = index - 1;
  while (before >= 0 && EMOJI_MODIFIER_OR_VS.test(at(before))) {
    before -= 1;
  }

  const after = index + 1;

  return (
    before >= 0 &&
    after < points.length &&
    EXTENDED_PICTOGRAPHIC.test(at(before)) &&
    EXTENDED_PICTOGRAPHIC.test(at(after))
  );
}

/** First offending character of `value`, or `null` when the text is clean. */
export function findInvisibleCharacter(
  value: string,
  options: InvisibleCharacterOptions
): InvisibleCharacterFinding | null {
  const points = Array.from(value);

  for (const [position, point] of points.entries()) {
    const code = point.codePointAt(0) as number;

    if (options.multiline && (code === TAB || code === LINE_FEED)) {
      continue;
    }

    if (code === ZWJ) {
      if (!isLegitimateZwj(points, position)) {
        return { code: INVISIBLE_CHARACTER_ERROR_CODE, position };
      }
      continue;
    }

    if (FORBIDDEN.test(point)) {
      return { code: INVISIBLE_CHARACTER_ERROR_CODE, position };
    }
  }

  return null;
}
