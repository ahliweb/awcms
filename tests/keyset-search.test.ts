/**
 * `_shared/keyset-search.ts` — search text and directional cursors (Issue
 * #1727). Pure; the database behaviour is in
 * `tests/integration/audit-events-search-paging.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  containsPattern,
  decodeDirectionalCursor,
  decodeIdCursor,
  decodeNameCursor,
  decodeSequenceCursor,
  encodeIdCursor,
  encodeNameCursor,
  encodeSequenceCursor,
  MAX_NAME_CURSOR_KEY_LENGTH,
  escapeLikePattern,
  MAX_SEARCH_LENGTH,
  parseSearchTerm,
  sanitizeSearchTerm,
  withDirection
} from "../src/modules/_shared/keyset-search";
import { encodeKeysetCursor } from "../src/modules/_shared/keyset-pagination";

const ID = "11111111-1111-4111-8111-111111111111";
const AT = "2026-07-17T10:00:00.029058+00:00";

describe("escapeLikePattern", () => {
  test("escapes the three LIKE metacharacters, backslash first", () => {
    expect(escapeLikePattern("%")).toBe("\\%");
    expect(escapeLikePattern("_")).toBe("\\_");
    expect(escapeLikePattern("\\")).toBe("\\\\");
    // Backslash is escaped ONCE: not doubled by the escapes added for % and _.
    expect(escapeLikePattern("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
  });

  test("leaves ordinary text alone", () => {
    expect(escapeLikePattern("login failed")).toBe("login failed");
  });
});

describe("containsPattern", () => {
  test("wraps an escaped term, and is null for no search", () => {
    expect(containsPattern("50%")).toBe("%50\\%%");
    expect(containsPattern(null)).toBeNull();
  });
});

describe("parseSearchTerm", () => {
  test("blank and absent mean no search", () => {
    expect(parseSearchTerm(null)).toEqual({ ok: true, term: null });
    expect(parseSearchTerm(undefined)).toEqual({ ok: true, term: null });
    expect(parseSearchTerm("   ")).toEqual({ ok: true, term: null });
  });

  test("trims, and accepts exactly the maximum length", () => {
    expect(parseSearchTerm("  rina ")).toEqual({ ok: true, term: "rina" });
    const longest = "a".repeat(MAX_SEARCH_LENGTH);
    expect(parseSearchTerm(longest)).toEqual({ ok: true, term: longest });
  });

  test("rejects over-long text and NUL (a 500 otherwise)", () => {
    expect(parseSearchTerm("a".repeat(MAX_SEARCH_LENGTH + 1))).toEqual({
      ok: false,
      reason: "too_long"
    });
    expect(parseSearchTerm("a\u0000b")).toEqual({
      ok: false,
      reason: "invalid_characters"
    });
  });
});

describe("sanitizeSearchTerm (screens never reject)", () => {
  test("strips NUL, truncates and trims", () => {
    expect(sanitizeSearchTerm("a\u0000b")).toBe("ab");
    expect(sanitizeSearchTerm("a".repeat(500))).toHaveLength(MAX_SEARCH_LENGTH);
    expect(sanitizeSearchTerm("   ")).toBeNull();
    expect(sanitizeSearchTerm("\u0000")).toBeNull();
  });
});

describe("directional cursors", () => {
  const encoded = encodeKeysetCursor(AT, ID);

  test("an unprefixed cursor means after, so every cursor already issued keeps its meaning", () => {
    expect(decodeDirectionalCursor(encoded)).toEqual({
      direction: "after",
      cursor: { createdAt: AT, id: ID }
    });
  });

  test("a b. prefix means before and round-trips", () => {
    const back = withDirection("before", encoded);
    expect(back.startsWith("b.")).toBe(true);
    expect(decodeDirectionalCursor(back)).toEqual({
      direction: "before",
      cursor: { createdAt: AT, id: ID }
    });
    expect(withDirection("after", encoded)).toBe(encoded);
  });

  test("junk is null, never a silent first page", () => {
    expect(decodeDirectionalCursor("")).toBeNull();
    expect(decodeDirectionalCursor("not-a-cursor")).toBeNull();
    expect(decodeDirectionalCursor("b.")).toBeNull();
    expect(decodeDirectionalCursor("b.b.")).toBeNull();
    // Valid base64url of the wrong shape.
    expect(
      decodeDirectionalCursor(Buffer.from("x|y").toString("base64url"))
    ).toBeNull();
  });
});

describe("sequence cursors (domain-event outbox, Issue #1727)", () => {
  test("round-trip, in both directions", () => {
    const bare = encodeSequenceCursor(1234);
    expect(decodeSequenceCursor(bare)).toEqual({
      direction: "after",
      sequence: "1234"
    });
    expect(decodeSequenceCursor(withDirection("before", bare))).toEqual({
      direction: "before",
      sequence: "1234"
    });
  });

  test("a (created_at, id) cursor is not a sequence cursor, and the reverse", () => {
    const time = encodeKeysetCursor(AT, ID);
    expect(decodeSequenceCursor(time)).toBeNull();
    expect(decodeSequenceCursor(withDirection("before", time))).toBeNull();
    expect(decodeDirectionalCursor(encodeSequenceCursor(7))).toBeNull();
  });

  test("anything that is not a canonical positive integer inside bigint range is refused", () => {
    for (const bad of [
      "",
      "!!!",
      "s:0",
      "s:-1",
      "s:1.5",
      "s:007",
      "s:abc",
      "s:1e3",
      "s: 5",
      `s:${"9".repeat(19)}`
    ]) {
      expect(
        decodeSequenceCursor(Buffer.from(bad).toString("base64url"))
      ).toBeNull();
    }
    // Raw base64url that decodes to a valid value but is not canonical.
    expect(decodeSequenceCursor(`${encodeSequenceCursor(5)}=`)).toBeNull();
  });
});

describe("name cursors (roles, users; Issue #1727)", () => {
  test("round-trip in both directions, including keys with separators and non-ASCII", () => {
    for (const key of [
      "owner",
      "a|b",
      "a.b",
      "b.c.d",
      'q"uote',
      "é–ü",
      " lead "
    ]) {
      const bare = encodeNameCursor(key, ID);
      expect(decodeNameCursor(bare)).toEqual({
        direction: "after",
        key,
        id: ID
      });
      expect(decodeNameCursor(withDirection("before", bare))).toEqual({
        direction: "before",
        key,
        id: ID
      });
    }
  });

  test("other cursor kinds do not decode as name cursors, and the reverse", () => {
    expect(decodeNameCursor(encodeKeysetCursor(AT, ID))).toBeNull();
    expect(decodeNameCursor(encodeSequenceCursor(5))).toBeNull();
    expect(decodeDirectionalCursor(encodeNameCursor("owner", ID))).toBeNull();
    expect(decodeSequenceCursor(encodeNameCursor("owner", ID))).toBeNull();
  });

  test("malformed, oversized, NUL-carrying, wrongly-tagged and non-canonical cursors are refused", () => {
    const enc = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");

    expect(decodeNameCursor("")).toBeNull();
    expect(decodeNameCursor("!!!")).toBeNull();
    expect(decodeNameCursor(enc(["n", "owner"]))).toBeNull();
    expect(decodeNameCursor(enc(["x", "owner", ID]))).toBeNull();
    expect(decodeNameCursor(enc(["n", 5, ID]))).toBeNull();
    expect(decodeNameCursor(enc(["n", "owner", "not-a-uuid"]))).toBeNull();
    expect(decodeNameCursor(enc(["n", "a\u0000b", ID]))).toBeNull();
    expect(
      decodeNameCursor(
        enc(["n", "x".repeat(MAX_NAME_CURSOR_KEY_LENGTH + 1), ID])
      )
    ).toBeNull();
    expect(
      decodeNameCursor(enc(["n", "x".repeat(MAX_NAME_CURSOR_KEY_LENGTH), ID]))
    ).not.toBeNull();
    // Valid payload, extra element or non-canonical spelling.
    expect(decodeNameCursor(enc(["n", "owner", ID, "extra"]))).toBeNull();
    expect(decodeNameCursor(`${encodeNameCursor("owner", ID)}=`)).toBeNull();
    expect(decodeNameCursor(enc({ 0: "n", 1: "owner", 2: ID }))).toBeNull();
  });
});

describe("id cursors (users; Issue #1727)", () => {
  test("round-trip in both directions, carrying only the id", () => {
    const bare = encodeIdCursor(ID);
    expect(Buffer.from(bare, "base64url").toString("utf8")).toBe(`i:${ID}`);
    expect(decodeIdCursor(bare)).toEqual({ direction: "after", id: ID });
    expect(decodeIdCursor(withDirection("before", bare))).toEqual({
      direction: "before",
      id: ID
    });
  });

  test("other cursor kinds do not decode as id cursors, and the reverse", () => {
    expect(decodeIdCursor(encodeKeysetCursor(AT, ID))).toBeNull();
    expect(decodeIdCursor(encodeSequenceCursor(5))).toBeNull();
    expect(decodeIdCursor(encodeNameCursor("owner", ID))).toBeNull();
    expect(decodeDirectionalCursor(encodeIdCursor(ID))).toBeNull();
    expect(decodeSequenceCursor(encodeIdCursor(ID))).toBeNull();
    expect(decodeNameCursor(encodeIdCursor(ID))).toBeNull();
  });

  test("anything that is not a canonical lower-case uuid is refused", () => {
    const enc = (value: string) => Buffer.from(value).toString("base64url");

    expect(decodeIdCursor("")).toBeNull();
    expect(decodeIdCursor("!!!")).toBeNull();
    expect(decodeIdCursor(enc("i:not-a-uuid"))).toBeNull();
    expect(decodeIdCursor(enc(`i:${ID}x`))).toBeNull();
    expect(
      decodeIdCursor(enc("i:AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"))
    ).toBeNull();
    expect(decodeIdCursor(enc(`x:${ID}`))).toBeNull();
    expect(decodeIdCursor(`${encodeIdCursor(ID)}=`)).toBeNull();
  });
});
