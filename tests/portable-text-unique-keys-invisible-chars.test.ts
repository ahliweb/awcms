import { describe, expect, test } from "bun:test";

import { findInvisibleCharacter } from "../src/modules/_shared/invisible-characters";
import { validatePortableTextDocument } from "../src/modules/blog-content/domain/portable-text-validation";
import {
  collectDocumentKeys,
  nextEditorKey,
  reserveEditorKeys,
  resetEditorKeysForTests
} from "../src/lib/ui/portable-text-editor";

function block(key: string, text = "x", extra: Record<string, unknown> = {}) {
  return {
    _type: "block",
    _key: key,
    style: "normal",
    children: [{ _type: "span", _key: `${key}s0`, text, marks: [] }],
    markDefs: [],
    ...extra
  };
}

function errorsOf(value: unknown): string[] {
  const result = validatePortableTextDocument(value);
  return result.valid
    ? []
    : result.errors.map((e) => `${e.field}: ${e.message}`);
}

describe("duplicate _key in one Portable Text document", () => {
  test("a clean document with distinct keys is accepted", () => {
    expect(validatePortableTextDocument([block("b0"), block("b1")]).valid).toBe(
      true
    );
  });

  test("two top-level nodes sharing a key are rejected at the second", () => {
    const errors = errorsOf([block("b1"), block("b2"), block("b1")]);
    expect(errors.some((e) => e.startsWith("bodyPortableText[2]._key"))).toBe(
      true
    );
  });

  test("a duplicate against an opaque (gallery / videoNews) node is rejected", () => {
    const gallery = { _type: "gallery", _key: "b1", items: [] };
    const video = {
      _type: "videoNews",
      _key: "b1",
      provider: "youtube",
      videoId: "abc"
    };
    expect(errorsOf([gallery, block("b1")]).length).toBeGreaterThan(0);
    expect(errorsOf([block("b1"), video]).length).toBeGreaterThan(0);
  });

  test("two spans of one block sharing a key are rejected", () => {
    const dup = block("b0");
    (dup.children as unknown[]).push({
      _type: "span",
      _key: "b0s0",
      text: "y",
      marks: []
    });
    expect(errorsOf([dup]).some((e) => e.includes("children[1]._key"))).toBe(
      true
    );
  });

  test("two markDefs of one block sharing a key are rejected", () => {
    const def = { _type: "link", _key: "k1", href: "/a" };
    const dup = block("b0", "x", { markDefs: [def, { ...def, href: "/b" }] });
    expect(errorsOf([dup]).some((e) => e.includes("markDefs[1]._key"))).toBe(
      true
    );
  });

  test("the same key in DIFFERENT arrays is fine (scope is per array)", () => {
    // block "b1" has span "b1" ... and another block's markDef is also "b1".
    const a = block("b1");
    (a.children[0] as { _key: string })._key = "b1";
    const b = block("b2", "x", {
      markDefs: [{ _type: "link", _key: "b1", href: "/a" }]
    });
    expect(validatePortableTextDocument([a, b]).valid).toBe(true);
  });

  test("the rejection message does not echo the key value", () => {
    const secret = "unique-key-value-xyz";
    const errors = errorsOf([block(secret), block(secret)]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(secret);
  });
});

describe("invisible characters in Portable Text span text", () => {
  const withText = (text: string) => [block("b0", text)];

  test.each([
    ["zero width space", "a\u200Bb"],
    ["zero width non-joiner", "a\u200Cb"],
    ["bidi override U+202E", "a\u202Eb"],
    ["bidi isolate U+2066", "a\u2066b"],
    ["BOM", "\uFEFFabc"],
    ["NUL", "a\u0000b"],
    ["C1 control", "a\u0085b"],
    ["carriage return", "a\rb"],
    ["lone ZWJ between letters", "a\u200Db"]
  ])("rejects %s", (_name, text) => {
    const errors = errorsOf(withText(text));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("invisible_character");
    expect(errors[0]).toContain("children[0].text");
  });

  test("reports the code-point position and never the value", () => {
    const errors = errorsOf(withText("😀ab\u200Bc"));
    expect(errors[0]).toContain("position 3");
    expect(errors[0]).not.toContain("\u200B");
  });

  test.each([
    ["Indonesian text", "Selamat pagi, Jakarta! Rp 1.500.000 – “kutipan”"],
    ["tab and newline (multi-line free text)", "a\tb\nc"],
    ["emoji", "ok 👍🏽 😀"],
    [
      "emoji ZWJ sequence",
      "family 👨\u200D👩\u200D👧 and heart ❤\uFE0F\u200D🔥"
    ],
    ["NFC accented", "café"]
  ])("accepts %s", (_name, text) => {
    expect(validatePortableTextDocument(withText(text)).valid).toBe(true);
  });

  test("gallery captions are checked too", () => {
    const gallery = {
      _type: "gallery",
      _key: "g0",
      items: [
        { mediaType: "image", url: "https://x.test/a.png", caption: "a\u202Eb" }
      ]
    };
    const errors = errorsOf([gallery]);
    expect(errors.some((e) => e.includes("items[0].caption"))).toBe(true);
  });
});

describe("findInvisibleCharacter", () => {
  test("single-line mode refuses tab and newline, multi-line allows them", () => {
    expect(findInvisibleCharacter("a\nb", { multiline: false })).not.toBeNull();
    expect(findInvisibleCharacter("a\tb", { multiline: false })).not.toBeNull();
    expect(findInvisibleCharacter("a\nb\tc", { multiline: true })).toBeNull();
  });

  test("a ZWJ at the string edge or after a non-emoji is refused", () => {
    expect(
      findInvisibleCharacter("\u200D😀", { multiline: true })
    ).not.toBeNull();
    expect(
      findInvisibleCharacter("😀\u200D", { multiline: true })
    ).not.toBeNull();
  });
});

describe("editor key generator never reuses a key already in the document", () => {
  test("skips every reserved b1..bN", () => {
    resetEditorKeysForTests();
    const existing = Array.from({ length: 500 }, (_, i) => `b${i}`);
    reserveEditorKeys(existing);
    const fresh = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const key = nextEditorKey("b");
      expect(existing).not.toContain(key);
      expect(fresh.has(key)).toBe(false);
      fresh.add(key);
    }
  });

  test("a gap in the reserved set is still skipped around", () => {
    resetEditorKeysForTests();
    reserveEditorKeys(["b1", "b3"]);
    expect([
      nextEditorKey("b"),
      nextEditorKey("b"),
      nextEditorKey("b")
    ]).toEqual(["b2", "b4", "b5"]);
  });

  test("collectDocumentKeys reads nodes, spans and markDefs, ignoring junk", () => {
    const doc = [
      block("b0", "x", {
        markDefs: [{ _type: "link", _key: "k1", href: "/a" }]
      }),
      { _type: "gallery", _key: "b1", items: [] },
      null,
      { _key: 5 }
    ];
    expect(new Set(collectDocumentKeys(doc))).toEqual(
      new Set(["b0", "b0s0", "k1", "b1"])
    );
  });

  test("keys stay deterministic across resets", () => {
    resetEditorKeysForTests();
    reserveEditorKeys(["b1"]);
    const first = [nextEditorKey("b"), nextEditorKey("b")];
    resetEditorKeysForTests();
    reserveEditorKeys(["b1"]);
    expect([nextEditorKey("b"), nextEditorKey("b")]).toEqual(first);
  });
});
