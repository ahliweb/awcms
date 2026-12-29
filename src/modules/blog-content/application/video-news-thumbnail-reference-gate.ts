import {
  collectBodyMediaReferences,
  type BodyFormats
} from "../domain/content-block-media-references";
import type { MediaLibraryPort } from "../../_shared/ports/media-library-port";

/**
 * Sibling to `news-media-reference-gate.ts`'s
 * `validateNewsMediaReferencesForFullOnlineR2Mode` (Issue #636) for the
 * `video_news` block's `thumbnailMediaObjectId` (Issue #639) — deliberately
 * kept as an entirely separate function/file rather than folding into that
 * one, so this issue's changes never touch #636's already-reviewed gate
 * function body (reduces merge-collision surface with any other in-flight
 * issue also extending content-block validation).
 *
 * Same mode-gating convention as #636: a no-op when full-online R2-only
 * mode is not active for the tenant. A custom thumbnail is OPTIONAL per the
 * issue's own Rules ("Tenant policy may optionally allow provider default
 * thumbnail") — even when the mode IS active, a `video_news` block with no
 * `thumbnailMediaObjectId` at all is valid; only a PRESENT reference must
 * resolve to a verified, same-tenant, non-deleted media object.
 */
export type VideoNewsThumbnailReferenceValidationError = {
  field: string;
  message: string;
  /** A code a screen can translate; `message` is English for API callers. */
  reason: "thumbnail_id_malformed" | "thumbnail_not_verified";
  /** 0-based place of the block in the body named by `field`. */
  blockIndex?: number;
};

export type VideoNewsThumbnailReferenceValidationResult =
  | { valid: true }
  | { valid: false; errors: VideoNewsThumbnailReferenceValidationError[] };

export async function validateVideoNewsThumbnailReferencesForFullOnlineR2Mode(
  tx: Bun.SQL,
  tenantId: string,
  body: BodyFormats,
  mediaPort: MediaLibraryPort,
  env: NodeJS.ProcessEnv = process.env
): Promise<VideoNewsThumbnailReferenceValidationResult> {
  if (body.bodyPortableText === undefined && !body.contentJson) {
    return { valid: true };
  }

  const modeActive = await mediaPort.isManagedMediaEnforcementActiveForTenant(
    tx,
    tenantId,
    env
  );

  if (!modeActive) {
    return { valid: true };
  }

  const errors: VideoNewsThumbnailReferenceValidationError[] = [];

  for (const { field, thumbnails, byBlock } of collectBodyMediaReferences(
    body
  )) {
    const { mediaObjectIds, violations } = thumbnails;
    const list = field === "contentJson" ? "contentJson.blocks" : field;

    for (const violation of violations) {
      errors.push({
        field,
        message: `${list}[${violation.blockIndex}].thumbnailMediaObjectId must be a valid UUID referencing a verified R2 media object in full-online R2-only mode.`,
        reason: "thumbnail_id_malformed",
        blockIndex: violation.blockIndex
      });
    }

    for (const mediaObjectId of mediaObjectIds) {
      const safe = await mediaPort.isMediaReferenceSafe(
        tx,
        tenantId,
        mediaObjectId
      );

      if (!safe) {
        errors.push({
          field,
          message: `${field} references thumbnailMediaObjectId "${mediaObjectId}" which does not exist, does not belong to this tenant, or is not a verified R2 media object.`,
          reason: "thumbnail_not_verified",
          blockIndex: byBlock.find((block) =>
            block.thumbnails.mediaObjectIds.includes(mediaObjectId)
          )?.blockIndex
        });
      }
    }
  }

  return errors.length > 0 ? { valid: false, errors } : { valid: true };
}
