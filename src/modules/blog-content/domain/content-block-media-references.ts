/**
 * Pure extraction of media references from `content_json` (Issue #636,
 * epic `news_portal`; extended by Issue #639 for the `video_news` block's
 * thumbnail). Deliberately separate from `content-block-rendering.ts`'s
 * renderer: this module answers "what does this content claim to
 * reference" (used by the application layer to verify those references
 * exist/are safe before a post/page is written), while the renderer
 * answers "how do I safely turn already-write-time-validated content into
 * HTML." Neither depends on the other.
 *
 * `collectBodyMediaReferences` at the end of this file reads both stored
 * formats of a body with these two extractions. The save gates and the
 * checklist before publishing all start there, so that one rule covers the
 * canonical body and the blocks of `contentJson`.
 *
 * `collectGalleryImageReferences` takes every gallery item that is not a
 * `"video"` for an image, because that is what a site that reads
 * `contentJson.blocks` shows it as. `"video"` gallery items were, and remain,
 * untouched by it: the media library holds images only, and a video news block
 * is a distinct block TYPE, not a gallery item. Issue #639 adds a second,
 * independent extraction function below (`collectVideoNewsThumbnailReferences`) for
 * the new `video_news` block type's OPTIONAL `thumbnailMediaObjectId`
 * field — additive, does not modify `collectGalleryImageReferences` at
 * all.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The entries that are objects, each with its place in the list. The renderers
 * skip an entry that is not an object and show the others, so this does too.
 */
function recordEntries(
  value: unknown
): [index: number, record: Record<string, unknown>][] {
  return Array.isArray(value)
    ? [...value.entries()].filter(
        (entry): entry is [number, Record<string, unknown>] =>
          isRecord(entry[1])
      )
    : [];
}

export type GalleryImageReferenceViolation = {
  /** 0-based index of the offending item within the `gallery` block's `items` array. */
  itemIndex: number;
  reason: "raw_url_not_allowed" | "media_object_id_missing_or_malformed";
  /**
   * The offending raw `url` value, only present when `reason` is
   * `"raw_url_not_allowed"` (Issue #640, content quality checklist) — lets a
   * caller classify the violation as a local path vs. an arbitrary external
   * URL (`content-quality-checklist.ts`'s `classifyRawImageUrl`) without a
   * second traversal of `contentJson` that could drift from this one.
   */
  rawUrl?: string;
};

export type GalleryImageReferences = {
  /** Deduplicated, well-formed-UUID `mediaObjectId`s referenced by image gallery items — candidates for existence/status verification. */
  mediaObjectIds: string[];
  /** Items that cannot possibly be valid in full-online R2-only mode, independent of whether any `mediaObjectId` actually resolves. */
  violations: GalleryImageReferenceViolation[];
};

/**
 * Scans every `gallery` block's `items` for entries that are not a video.
 * Deliberately tolerant of malformed/unknown shapes elsewhere in
 * `contentJson` (mirrors `content-block-rendering.ts`'s own "skip, don't
 * throw" convention) — this function's job is only to enumerate what a
 * caller must verify, not to fully validate `contentJson`'s shape (that
 * remains `validateContentJsonField`'s job).
 */
export function collectGalleryImageReferences(
  contentJson: Record<string, unknown>
): GalleryImageReferences {
  const mediaObjectIds = new Set<string>();
  const violations: GalleryImageReferenceViolation[] = [];

  for (const [, block] of recordEntries(contentJson.blocks)) {
    if (block.type !== "gallery") {
      continue;
    }

    for (const [itemIndex, item] of recordEntries(block.items)) {
      if (item.mediaType === "video") {
        continue;
      }

      if (typeof item.url === "string" && item.url.trim().length > 0) {
        violations.push({
          itemIndex,
          reason: "raw_url_not_allowed",
          rawUrl: item.url
        });
        continue;
      }

      if (
        typeof item.mediaObjectId !== "string" ||
        !UUID_PATTERN.test(item.mediaObjectId)
      ) {
        violations.push({
          itemIndex,
          reason: "media_object_id_missing_or_malformed"
        });
        continue;
      }

      mediaObjectIds.add(item.mediaObjectId);
    }
  }

  return { mediaObjectIds: [...mediaObjectIds], violations };
}

export type VideoNewsThumbnailReferenceViolation = {
  /** 0-based index of the offending block within `contentJson.blocks`. */
  blockIndex: number;
  reason: "media_object_id_malformed";
};

export type VideoNewsThumbnailReferences = {
  /** Deduplicated, well-formed-UUID `thumbnailMediaObjectId`s referenced by `video_news` blocks — candidates for existence/status verification. */
  mediaObjectIds: string[];
  /** `video_news` blocks whose PRESENT `thumbnailMediaObjectId` cannot possibly be valid, independent of whether it actually resolves. */
  violations: VideoNewsThumbnailReferenceViolation[];
};

/**
 * Scans every `video_news` block for its optional `thumbnailMediaObjectId`
 * (Issue #639). A custom thumbnail is OPTIONAL (the issue's own Rules allow
 * a tenant to fall back to the provider's default thumbnail instead), so a
 * MISSING `thumbnailMediaObjectId` is never a violation — only a PRESENT
 * but malformed (non-UUID) one is. Existence/tenant-ownership/verified-
 * status checking of the ids returned here is the caller's job
 * (`application/video-news-thumbnail-reference-gate.ts`), same
 * "extraction is pure, verification needs a DB round trip" split
 * `collectGalleryImageReferences` established.
 */
export function collectVideoNewsThumbnailReferences(
  contentJson: Record<string, unknown>
): VideoNewsThumbnailReferences {
  const mediaObjectIds = new Set<string>();
  const violations: VideoNewsThumbnailReferenceViolation[] = [];

  for (const [blockIndex, block] of recordEntries(contentJson.blocks)) {
    if (
      block.type !== "video_news" ||
      block.thumbnailMediaObjectId === undefined ||
      block.thumbnailMediaObjectId === null
    ) {
      continue;
    }

    if (
      typeof block.thumbnailMediaObjectId !== "string" ||
      !UUID_PATTERN.test(block.thumbnailMediaObjectId)
    ) {
      violations.push({ blockIndex, reason: "media_object_id_malformed" });
      continue;
    }

    mediaObjectIds.add(block.thumbnailMediaObjectId);
  }

  return { mediaObjectIds: [...mediaObjectIds], violations };
}

/**
 * Projects a Portable Text document into the `{ blocks: [...] }` shape the two
 * collectors above read.
 *
 * Deliberately a shape adapter rather than a second extractor: "which gallery
 * item references a media object" is a rule with a write-time half and a
 * render-time half. Re-implementing the UUID check, the image-only filter and
 * the missing-vs-malformed distinction here would give the two halves two
 * chances to drift.
 *
 * Only the two media-bearing node types keep their content; every other node
 * leaves an empty block, so that the place of a block stays the place of its
 * node. `portableTextToContentBlocks` cannot be reused for this because it
 * assumes a well-formed document and this input comes straight from jsonb.
 */
export function portableTextMediaProjection(
  document: unknown
): Record<string, unknown> {
  if (!Array.isArray(document)) {
    return {};
  }

  return {
    blocks: document.map((node: unknown) => {
      if (isRecord(node) && node._type === "gallery") {
        return { type: "gallery", items: node.items };
      }

      if (isRecord(node) && node._type === "videoNews") {
        return {
          type: "video_news",
          thumbnailMediaObjectId: node.thumbnailMediaObjectId
        };
      }

      return {};
    })
  };
}

/** Both formats of a body, as a request or a stored row holds them. */
export type BodyFormats = {
  /** The canonical body (ADR-0100). `undefined` when a request leaves it out. */
  bodyPortableText: unknown;
  /** The envelope, whose `blocks` other sites read. `undefined` when a request leaves it out. */
  contentJson: Record<string, unknown> | undefined;
};

/** The references of ONE block, with its place in the body. */
export type BlockMediaReferences = {
  blockIndex: number;
  images: GalleryImageReferences;
  thumbnails: VideoNewsThumbnailReferences;
};

export type BodyMediaReferences = {
  /** The field that holds these references, to name it in an answer. */
  field: keyof BodyFormats;
  images: GalleryImageReferences;
  thumbnails: VideoNewsThumbnailReferences;
  /** The same references block by block, so an answer can say where one is. */
  byBlock: BlockMediaReferences[];
};

/**
 * The media references of a body, for each of its formats: the canonical body
 * first, because readers here see that one, then the blocks of `contentJson`.
 */
export function collectBodyMediaReferences(
  body: BodyFormats
): BodyMediaReferences[] {
  const collect = (
    field: keyof BodyFormats,
    blocks: Record<string, unknown>
  ) => ({
    field,
    images: collectGalleryImageReferences(blocks),
    thumbnails: collectVideoNewsThumbnailReferences(blocks),
    byBlock: recordEntries(blocks.blocks).map(([blockIndex, block]) => ({
      blockIndex,
      images: collectGalleryImageReferences({ blocks: [block] }),
      thumbnails: collectVideoNewsThumbnailReferences({ blocks: [block] })
    }))
  });

  return [
    collect(
      "bodyPortableText",
      portableTextMediaProjection(body.bodyPortableText)
    ),
    collect("contentJson", body.contentJson ?? {})
  ];
}
