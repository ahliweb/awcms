/**
 * The blog editor must tell an author why a body block was refused. A raw field
 * path such as `bodyPortableText[1].children[0].text` is not actionable, and an
 * invisible character cannot be found by eye.
 */
import { describe, expect, test } from "bun:test";

import { describeRejectedFields } from "../src/lib/ui/admin-field-errors-client";
import { validatePortableTextDocument } from "../src/modules/blog-content/domain/portable-text-validation";

const labels = { bodyPortableText: "Body", title: "Title" };

function block(key: string, text: string) {
  return {
    _type: "block",
    _key: key,
    style: "normal",
    markDefs: [],
    children: [{ _type: "span", _key: `${key}s`, text, marks: [] }]
  };
}

describe("describeRejectedFields with block-level errors", () => {
  test("shows the block number and the reason from the real validator", () => {
    const result = validatePortableTextDocument([
      block("a", "fine"),
      block("b", "x\u200By")
    ]);
    const errors = result.valid ? [] : result.errors;

    const shown = describeRejectedFields(errors, labels);

    expect(shown).toStartWith("Block 2: ");
    expect(shown).toContain("invisible_character");
    expect(shown).not.toContain("bodyPortableText");
    expect(shown).not.toContain("\u200B");
  });

  test("keeps the field-name sentence for every other error", () => {
    expect(
      describeRejectedFields(
        [{ field: "title", message: "title is required." }],
        labels
      )
    ).toBe("The server rejected Title. Correct that field and try again.");
  });

  test("does not echo a message that only starts with the word Block", () => {
    expect(
      describeRejectedFields(
        [{ field: "title", message: "Block list <input> is not allowed." }],
        labels
      )
    ).toBe("The server rejected Title. Correct that field and try again.");
  });

  test("returns null when no field is named", () => {
    expect(describeRejectedFields([], labels)).toBeNull();
  });
});
