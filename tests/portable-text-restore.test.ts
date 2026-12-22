import { describe, expect, test } from "bun:test";

import { prepareRestoredBody } from "../src/modules/blog-content/domain/portable-text-restore";

const block = (key: string, text = "x") => ({
  _type: "block",
  _key: key,
  style: "normal",
  children: [{ _type: "span", _key: `${key}s0`, text, marks: [] }],
  markDefs: []
});

describe("prepareRestoredBody", () => {
  test("a revision with duplicate keys restores with unique keys", () => {
    const result = prepareRestoredBody([block("b1"), block("b1"), block("b2")]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const keys = (result.body as { _key: string }[]).map((n) => n._key);
    expect(new Set(keys).size).toBe(3);
  });

  test("a clean revision comes back as the same value", () => {
    const body = [block("b0"), block("b1")];
    const result = prepareRestoredBody(body);
    expect(result.ok && result.body).toBe(body);
  });

  test("a revision with a zero-width space is refused with block-numbered errors", () => {
    const result = prepareRestoredBody([block("b0"), block("b1", "a\u200Bb")]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toContain("Block 2");
    expect(result.errors[0]?.message).toContain("invisible_character");
  });
});
