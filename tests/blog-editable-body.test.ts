/**
 * Which body the admin editor opens for a post (Issue #2216).
 *
 * Pure: no database, no network. The screen itself is driven by
 * `tests/e2e/admin-blog-edit-legacy-body.e2e.ts`.
 */
import { describe, expect, test } from "bun:test";

import { resolveEditableBody } from "../src/modules/blog-content/domain/editable-body";

function openLegacy(...blocks: unknown[]) {
  return resolveEditableBody({ bodyPortableText: [], contentJson: { blocks } });
}

describe("resolveEditableBody", () => {
  test("opens the canonical body when there is one, whatever the blocks say", () => {
    const canonical = [
      {
        _type: "block",
        _key: "k1",
        style: "normal",
        children: [{ _type: "span", _key: "s1", text: "Baru", marks: [] }],
        markDefs: []
      }
    ];

    expect(
      resolveEditableBody({
        bodyPortableText: canonical,
        contentJson: { blocks: [{ type: "heading", level: 7, text: "Lama" }] }
      })
    ).toBe(canonical as never);
  });

  test("opens a legacy body converted, not empty", () => {
    expect(
      openLegacy(
        { type: "heading", level: 2, text: "Judul" },
        { type: "paragraph", text: "Isi lama" }
      )
    ).toMatchObject([
      { _type: "block", style: "h2", children: [{ text: "Judul" }] },
      { _type: "block", style: "normal", children: [{ text: "Isi lama" }] }
    ]);
  });

  test("opens an empty editor for a post that has no body at all", () => {
    for (const contentJson of [
      {},
      { blocks: [] },
      { sidecar: true },
      { blocks: [{ type: "list", ordered: false, items: [] }] }
    ]) {
      expect(
        resolveEditableBody({ bodyPortableText: [], contentJson })
      ).toEqual([]);
    }
  });

  test.each([
    [
      "a heading level that does not exist",
      { type: "heading", level: 7, text: "x" }
    ],
    [
      "text the validator refuses",
      { type: "paragraph", text: "<script>1</script>" }
    ],
    ["a paragraph without text", { type: "paragraph" }],
    ["a list without items", { type: "list", ordered: false }],
    ["an entry that is not an object", null],
    ["only unknown block types", { type: "table", rows: [] }],
    [
      "a caption that breaks the text derivation",
      {
        type: "gallery",
        items: [{ mediaType: "image", url: "/a.jpg", caption: 5 }]
      }
    ]
  ])("offers no editor over stored blocks with %s", (_label, block) => {
    expect(openLegacy(block)).toBeNull();
  });

  // Refusing to open it would hide the one place where the author can fix it.
  test.each([
    ["a zero-width space", "Isi\u200b lama"],
    ["a byte order mark", "\ufeffIsi lama"],
    ["a bidirectional override", "Isi \u202elama"]
  ])("opens a legacy body that holds %s, unchanged", (_label, text) => {
    expect(openLegacy({ type: "paragraph", text })).toMatchObject([
      { children: [{ text }] }
    ]);
  });

  test("still offers no editor when something else is refused as well", () => {
    expect(
      openLegacy(
        { type: "paragraph", text: "Isi\u200b lama" },
        { type: "heading", level: 7, text: "Judul" }
      )
    ).toBeNull();
  });

  // Opening the rest would lose the unknown block on the first save.
  test("offers no editor when only one of several blocks has an unknown type", () => {
    expect(
      openLegacy(
        { type: "paragraph", text: "Isi" },
        { type: "ordered_list", items: ["Satu"] }
      )
    ).toBeNull();
  });
});
