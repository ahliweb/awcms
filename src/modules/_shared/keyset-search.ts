/**
 * Search text and bidirectional paging for tenant-scoped, keyset-ordered
 * System list screens (Issue #1727).
 *
 * Sits beside `keyset-pagination.ts` and changes nothing in it. Two jobs:
 *
 * 1. SEARCH TEXT. A `q` parameter becomes an `ILIKE '%…%' ESCAPE '\'` pattern.
 *    The user's text is DATA: `%`, `_` and `\` are escaped so they match
 *    themselves, never as wildcards (a `q` of `%` must not match every row,
 *    and `_` must not match any single character). The term is bounded in
 *    length and may not carry a NUL byte (PostgreSQL rejects `\u0000` in text,
 *    which would surface as a 500 the caller cannot act on).
 *
 * 2. DIRECTION. A page screen needs Previous as well as Next. The cursor stays
 *    the opaque `(created_at, id)` position; "going back" is encoded as a
 *    `b.` prefix on the same payload (`base64url` never contains a `.`), and a
 *    cursor with no prefix means "after" — so every cursor the JSON API has
 *    ever issued keeps its meaning.
 */
import { decodeKeysetCursor, type KeysetCursor } from "./keyset-pagination";

/** Longest search text honoured by a list endpoint. */
export const MAX_SEARCH_LENGTH = 100;

export type SearchTermResult =
  | { ok: true; term: string | null }
  | { ok: false; reason: "too_long" | "invalid_characters" };

/**
 * Validates the raw `q` of an API request. `null`/blank means "no search".
 * Over-long or NUL-carrying input is REJECTED (a machine client wants to be
 * told); a screen should use {@link sanitizeSearchTerm} instead, which never
 * rejects because its input is a URL anyone can edit.
 */
export function parseSearchTerm(
  raw: string | null | undefined
): SearchTermResult {
  if (raw === null || raw === undefined) return { ok: true, term: null };
  if (raw.includes("\u0000"))
    return { ok: false, reason: "invalid_characters" };

  const term = raw.trim();
  if (term.length > MAX_SEARCH_LENGTH) return { ok: false, reason: "too_long" };

  return { ok: true, term: term === "" ? null : term };
}

/** For SSR screens: strips NUL, trims and truncates; never rejects. */
export function sanitizeSearchTerm(raw: string): string | null {
  const term = raw
    .replaceAll("\u0000", "")
    .trim()
    .slice(0, MAX_SEARCH_LENGTH)
    .trim();

  return term === "" ? null : term;
}

/**
 * Escapes the three characters that mean something to `LIKE` (`\` first, so
 * the escapes added for the other two are not themselves doubled).
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The bound pattern for `column ILIKE ${pattern} ESCAPE '\\'`, or `null` when
 * there is no search (so the SQL's `${pattern}::text IS NULL OR …` guard
 * short-circuits).
 */
export function containsPattern(term: string | null): string | null {
  return term === null ? null : `%${escapeLikePattern(term)}%`;
}

export type PageDirection = "after" | "before";

const BEFORE_PREFIX = "b.";

export type DirectionalCursor = {
  direction: PageDirection;
  cursor: KeysetCursor;
};

/** `null` for anything that is not a well-formed cursor of ours. */
export function decodeDirectionalCursor(raw: string): DirectionalCursor | null {
  const before = raw.startsWith(BEFORE_PREFIX);
  const cursor = decodeKeysetCursor(
    before ? raw.slice(BEFORE_PREFIX.length) : raw
  );

  return cursor === null
    ? null
    : { direction: before ? "before" : "after", cursor };
}

/** Wraps an {@link encodeKeysetCursor} value with its direction of travel. */
export function withDirection(
  direction: PageDirection,
  encodedCursor: string
): string {
  return direction === "before"
    ? `${BEFORE_PREFIX}${encodedCursor}`
    : encodedCursor;
}
