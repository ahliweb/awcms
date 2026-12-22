import {
  hasCanonicalPortableTextBody,
  type BlogBodySource
} from "./blog-body-rendering";
import { convertLegacyBody } from "./legacy-body-conversion";
import type { PortableTextDocument } from "./portable-text";

/**
 * The body the admin editor may open for a row, or `null` when it must not
 * offer one (Issue #2216).
 *
 * A row the backfill has not converted has an empty canonical body and its text
 * in `content_json.blocks`. Opening the canonical column alone would show an
 * empty editor, and the next save would replace the stored blocks with whatever
 * was typed into it.
 *
 * `null` means blocks are stored but cannot be converted, so an editor could
 * only overwrite them. A body whose only fault is an invisible character does
 * open: the save is refused with the block number until the author removes it.
 *
 * Pure module: no database, no config, no I/O.
 */
export function resolveEditableBody(
  body: BlogBodySource
): PortableTextDocument | null {
  if (hasCanonicalPortableTextBody(body)) {
    return body.bodyPortableText as PortableTextDocument;
  }

  const legacy = convertLegacyBody(body.contentJson);

  if (legacy.kind === "invalid") {
    return null;
  }

  return legacy.kind === "nothing-to-convert" ? [] : legacy.document;
}
