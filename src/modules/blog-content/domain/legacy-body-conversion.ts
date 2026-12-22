import type { PortableTextDocument } from "./portable-text";
import {
  contentBlocksToPortableText,
  portableTextToPlainText,
  readLegacyBlocks
} from "./portable-text-conversion";
import { validatePortableTextDocument } from "./portable-text-validation";

export type LegacyBodyConversion =
  | { kind: "converted"; document: PortableTextDocument; plainText: string }
  /** No `blocks` array, or no block of a known type. */
  | { kind: "nothing-to-convert" }
  /** The write path would refuse the result. `field` is a path, never content. */
  | { kind: "invalid"; field: string };

/**
 * Converts a stored `content_json` body into one the write path accepts, or
 * says why it cannot.
 *
 * Legacy `blocks` were never validated structurally, so a converted document
 * can still be one that no save would accept, such as a level 7 heading.
 *
 * Pure module: no database, no config, no I/O.
 */
export function convertLegacyBody(contentJson: unknown): LegacyBodyConversion {
  const blocks = readLegacyBlocks(contentJson);

  if (blocks === null) {
    return { kind: "nothing-to-convert" };
  }

  try {
    const document = contentBlocksToPortableText(blocks);

    if (document.length === 0) {
      return { kind: "nothing-to-convert" };
    }

    const result = validatePortableTextDocument(document);

    return result.valid
      ? {
          kind: "converted",
          document,
          plainText: portableTextToPlainText(document)
        }
      : { kind: "invalid", field: result.errors[0]!.field };
  } catch {
    // Both conversions trust their input type, so a stored `list` without
    // `items` or a caption that is a number makes them throw.
    return { kind: "invalid", field: "content_json.blocks" };
  }
}
