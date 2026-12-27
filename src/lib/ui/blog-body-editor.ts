/**
 * The ONE conversion between the plain text an author types into the body
 * `<textarea>` of a create form and the Portable Text the blog API stores
 * (ADR-0100). `/admin/blog` and `/admin/blog-pages` use it for a new draft; a
 * stored body is edited in `PortableTextEditor.astro`.
 *
 * Pure: no DOM, no fetch, no database.
 */
import type { PortableTextBlock } from "../../modules/blog-content/domain/portable-text";

/**
 * A blank line separates paragraphs, the one convention a plain `<textarea>`
 * can carry without inventing a markup language the renderer does not read.
 * A single newline stays INSIDE its paragraph, so a wrapped sentence is not
 * torn into two blocks.
 */
const PARAGRAPH_BREAK = /\r?\n[ \t]*\r?\n/;

/** Empty in, empty out: "the body is empty" is a message the form owns. */
export function buildPortableTextFromBodyText(
  bodyText: string
): PortableTextBlock[] {
  return bodyText
    .split(PARAGRAPH_BREAK)
    .map((paragraph) => paragraph.replace(/\r\n/g, "\n").trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((text, index) => ({
      _type: "block",
      _key: `b${index}`,
      style: "normal",
      children: [{ _type: "span", _key: `b${index}s0`, text, marks: [] }],
      markDefs: []
    }));
}
