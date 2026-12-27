/**
 * The text of a create form as Portable Text, and the name of the field the
 * server refused (Issue #2424). Pure.
 */
import { describe, expect, test } from "bun:test";

import { buildPortableTextFromBodyText } from "../src/lib/ui/blog-body-editor";
import { describeRejectedFields } from "../src/lib/ui/admin-field-errors-client";
import { validatePortableTextDocument } from "../src/modules/blog-content/domain/portable-text-validation";

describe("buildPortableTextFromBodyText", () => {
  test("a blank line starts a new block, a single line break does not", () => {
    const body = buildPortableTextFromBodyText(
      "  One\r\nstill one\r\n \r\nTwo\n\n\n\nThree  "
    );

    expect(body.map((block) => block.children.map(({ text }) => text))).toEqual(
      [["One\nstill one"], ["Two"], ["Three"]]
    );
    expect(new Set(body.map((block) => block._key)).size).toBe(3);
    expect(validatePortableTextDocument(body)).toMatchObject({ valid: true });
  });

  test("text without a word is an empty body", () => {
    expect(buildPortableTextFromBodyText(" \n\n \r\n ")).toEqual([]);
  });
});

describe("describeRejectedFields", () => {
  const labels = { bodyPortableText: "Body", title: "Title" };
  const named = (...fields: string[]) =>
    describeRejectedFields(
      fields.map((field) => ({ field, message: "refused" })),
      labels
    );

  test("a path inside a field takes the label of that field, once", () => {
    expect(
      named(
        "bodyPortableText[0].markDefs[0].href",
        "bodyPortableText[2].style",
        "title"
      )
    ).toBe(
      "The server rejected Body, Title. Correct those fields and try again."
    );
  });

  test("a field without a label keeps its own name", () => {
    expect(named("seo.title")).toContain("rejected seo.title.");
  });
});
