import { CONTENT_BLOCK_TYPES } from "./content-block-rendering";
import { containsUnsafeHtml } from "./content-validation";
import type { PortableTextDocument } from "./portable-text";
import {
  contentBlocksToPortableText,
  portableTextToPlainText,
  readLegacyBlocks
} from "./portable-text-conversion";
import {
  isInvisibleCharacterError,
  validatePortableTextDocument
} from "./portable-text-validation";

export type LegacyBodyConversion =
  | { kind: "converted"; document: PortableTextDocument; plainText: string }
  /** No `blocks` array, or nothing in it. */
  | { kind: "nothing-to-convert" }
  /**
   * Complete, but it holds an invisible character. Only the author may remove
   * it, so an editor opens this body and no job writes it.
   */
  | { kind: "needs-author"; document: PortableTextDocument; field: string }
  /** The result would be refused or incomplete. `field` is a path, never content. */
  | { kind: "invalid"; field: string };

function hasKnownType(block: unknown): boolean {
  const type = (block as { type?: unknown } | null)?.type;

  return (CONTENT_BLOCK_TYPES as readonly unknown[]).includes(type);
}

/**
 * Converts a stored `content_json` body into one the write path accepts, or
 * says why it cannot.
 *
 * Legacy `blocks` were never validated structurally. A converted document can
 * be one that no save would accept, such as a level 7 heading, and the
 * converter drops a block of a type it does not know, such as `ordered_list`.
 * Both are refused, so that no caller stores a body with a part missing.
 *
 * Pure module: no database, no config, no I/O.
 */
export function convertLegacyBody(contentJson: unknown): LegacyBodyConversion {
  const blocks = readLegacyBlocks(contentJson);

  if (blocks === null) {
    return { kind: "nothing-to-convert" };
  }

  const unknownIndex = blocks.findIndex((block) => !hasKnownType(block));

  if (unknownIndex !== -1) {
    return {
      kind: "invalid",
      field: `content_json.blocks[${unknownIndex}].type`
    };
  }

  try {
    const document = contentBlocksToPortableText(blocks);

    if (document.length === 0) {
      return { kind: "nothing-to-convert" };
    }

    const result = validatePortableTextDocument(document);

    if (result.valid) {
      return {
        kind: "converted",
        document,
        plainText: portableTextToPlainText(document)
      };
    }

    const { field } = result.errors[0]!;
    const onlyInvisibleCharacters =
      result.errors.every(isInvisibleCharacterError) &&
      // The validator skips this check once it has found another error.
      !containsUnsafeHtml(JSON.stringify(document));

    return onlyInvisibleCharacters
      ? { kind: "needs-author", document, field }
      : { kind: "invalid", field };
  } catch {
    // Both conversions trust their input type, so a stored `list` without
    // `items` or a caption that is a number makes them throw.
    return { kind: "invalid", field: "content_json.blocks" };
  }
}
