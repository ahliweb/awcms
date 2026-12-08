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

/**
 * Sequence cursors — for lists ordered by a monotonic `bigint` identity column
 * (the domain-event outbox's `event_sequence`) instead of `(created_at, id)`.
 *
 * The position is the sequence number itself, compared as a NUMBER in SQL
 * (`event_sequence < ${n}::bigint`), never a timestamp: a timestamp is the
 * commit-time-ambiguous value the outbox ordering exists to avoid. The wire
 * form carries the same `b.` direction prefix as {@link withDirection} and a
 * distinct `s` tag inside the base64url payload, so a `(created_at, id)`
 * cursor handed to a sequence list (or the reverse) fails to decode instead of
 * being misread.
 */
const SEQUENCE_TAG = "s:";
/** `bigint` holds at most 19 digits; 18 keeps the value inside it with room. */
const SEQUENCE_PATTERN = /^[1-9][0-9]{0,17}$/;

export type SequenceCursor = { direction: PageDirection; sequence: string };

/** The bare (undirected) cursor for one row's sequence number. */
export function encodeSequenceCursor(sequence: number | string): string {
  return Buffer.from(`${SEQUENCE_TAG}${String(sequence)}`, "utf-8").toString(
    "base64url"
  );
}

/** `null` for anything that is not a well-formed sequence cursor of ours. */
export function decodeSequenceCursor(raw: string): SequenceCursor | null {
  const before = raw.startsWith(BEFORE_PREFIX);
  const body = before ? raw.slice(BEFORE_PREFIX.length) : raw;
  const decoded = Buffer.from(body, "base64url").toString("utf-8");

  if (!decoded.startsWith(SEQUENCE_TAG)) return null;

  const sequence = decoded.slice(SEQUENCE_TAG.length);

  // Re-encoding must reproduce the input: rejects base64url that merely
  // decodes to something plausible (stray characters, non-canonical padding).
  if (
    !SEQUENCE_PATTERN.test(sequence) ||
    encodeSequenceCursor(sequence) !== body
  )
    return null;

  return { direction: before ? "before" : "after", sequence };
}

/**
 * Name cursors — for lists ordered by a TEXT key then `id` (roles by
 * `role_code`, users by display name), where neither a timestamp nor a
 * sequence exists to carry the position.
 *
 * The key is data a user chose, so it is length-bounded, NUL-free, and carried
 * as JSON (`["n", key, id]`) rather than a delimited string: a `|` or `.` in a
 * role code can then never be mistaken for the separator. SQL compares it with
 * `(key, id) > (${key}, ${id}::uuid)` under the column's own collation — the
 * same collation the `ORDER BY` uses, so the comparison and the order agree.
 */
const NAME_TAG = "n";
/** Longest key a name cursor will carry (role codes and display names are shorter). */
export const MAX_NAME_CURSOR_KEY_LENGTH = 300;
const NAME_CURSOR_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type NameCursor = {
  direction: PageDirection;
  key: string;
  id: string;
};

/** The bare (undirected) cursor for one row's `(key, id)`. */
export function encodeNameCursor(key: string, id: string): string {
  return Buffer.from(JSON.stringify([NAME_TAG, key, id]), "utf-8").toString(
    "base64url"
  );
}

/** `null` for anything that is not a well-formed name cursor of ours. */
export function decodeNameCursor(raw: string): NameCursor | null {
  const before = raw.startsWith(BEFORE_PREFIX);
  const body = before ? raw.slice(BEFORE_PREFIX.length) : raw;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
  } catch {
    return null;
  }

  if (!Array.isArray(parsed) || parsed.length !== 3) return null;

  const [tag, key, id] = parsed as unknown[];

  if (
    tag !== NAME_TAG ||
    typeof key !== "string" ||
    typeof id !== "string" ||
    key.length > MAX_NAME_CURSOR_KEY_LENGTH ||
    key.includes("\u0000") ||
    !NAME_CURSOR_ID_PATTERN.test(id) ||
    // Canonical form only: stray base64url characters or padding are refused.
    encodeNameCursor(key, id) !== body
  ) {
    return null;
  }

  return { direction: before ? "before" : "after", key, id };
}

/**
 * Id cursors — for lists whose sort key is chosen by the caller (users by
 * login identifier, status or name) and whose key may be PERSONAL DATA.
 *
 * The cursor carries ONLY the anchor row's id. SQL resolves the anchor's
 * current sort key itself (`(key, id) > (SELECT key, id … WHERE id = ${id})`),
 * so no name, address or status is ever written into a URL, a log line or a
 * browser history entry, and a row renamed between two pages still has a
 * well-defined position. An anchor that no longer exists yields an empty page
 * (fail-closed), never "the first page".
 */
const ID_TAG = "i:";
const ID_CURSOR_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type IdCursor = { direction: PageDirection; id: string };

/** The bare (undirected) cursor for one row's id. */
export function encodeIdCursor(id: string): string {
  return Buffer.from(`${ID_TAG}${id.toLowerCase()}`, "utf-8").toString(
    "base64url"
  );
}

/** `null` for anything that is not a well-formed id cursor of ours. */
export function decodeIdCursor(raw: string): IdCursor | null {
  const before = raw.startsWith(BEFORE_PREFIX);
  const body = before ? raw.slice(BEFORE_PREFIX.length) : raw;
  const decoded = Buffer.from(body, "base64url").toString("utf-8");

  if (!decoded.startsWith(ID_TAG)) return null;

  const id = decoded.slice(ID_TAG.length);

  if (!ID_CURSOR_PATTERN.test(id) || encodeIdCursor(id) !== body) return null;

  return { direction: before ? "before" : "after", id };
}
