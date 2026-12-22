/**
 * What a stored legacy body becomes once the write path refuses invisible
 * characters (ADR-0100 addendum): the backfill must leave such a row alone, and
 * an author must still be able to open it.
 *
 * Pure: no database, no network.
 */
import { describe, expect, test } from "bun:test";

import { convertLegacyBody } from "../src/modules/blog-content/domain/legacy-body-conversion";
import { validatePortableTextDocument } from "../src/modules/blog-content/domain/portable-text-validation";

const convert = (...blocks: unknown[]) => convertLegacyBody({ blocks });

describe("convertLegacyBody", () => {
  test("turns CRLF and a lone CR into a line feed, in text, items and captions", () => {
    const body = convert(
      { type: "paragraph", text: "Satu\r\nDua\rTiga" },
      { type: "list", ordered: false, items: ["Empat\r\nLima"] },
      {
        type: "gallery",
        items: [{ mediaType: "image", url: "/a.jpg", caption: "Enam\r\nTujuh" }]
      }
    );

    expect(body).toMatchObject({
      kind: "converted",
      document: [
        { children: [{ text: "Satu\nDua\nTiga" }] },
        { children: [{ text: "Empat\nLima" }] },
        { items: [{ caption: "Enam\nTujuh" }] }
      ]
    });
  });

  test("hands a body with invisible characters to the author, with the text as stored", () => {
    const text = "Isi\u200b lama";
    const body = convert(
      { type: "paragraph", text: "Aman" },
      { type: "paragraph", text }
    );

    expect(body).toMatchObject({
      kind: "needs-author",
      document: [{}, { children: [{ text }] }],
      field: "bodyPortableText[1].children[0].text"
    });
  });

  test("never calls such a body converted, because no save would accept it", () => {
    const body = convert({ type: "paragraph", text: "\ufeffIsi" });

    expect(body.kind).toBe("needs-author");
    expect(
      validatePortableTextDocument((body as { document: unknown }).document)
        .valid
    ).toBe(false);
  });

  test.each([
    ["a heading level", { type: "heading", level: 7, text: "Judul" }],
    ["unsafe HTML", { type: "paragraph", text: "<script>1</script>" }]
  ])("a body that is refused for %s as well stays invalid", (_label, block) => {
    expect(convert({ type: "paragraph", text: "Isi\u200b" }, block).kind).toBe(
      "invalid"
    );
  });
});
