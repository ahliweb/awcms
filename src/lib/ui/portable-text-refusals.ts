/**
 * Why a body save was refused, in the words of the screen (Issue #2440).
 *
 * The API answers `error.details`: a field path from the Portable Text
 * validator, or a reason code and a block index from the media gates. Its
 * English sentences are never shown.
 *
 * Pure: no DOM, no fetch.
 */
import type { ApiFieldError } from "./admin-field-errors-client";

export type BodyRefusalReason =
  | "image_by_address"
  | "image_reference_invalid"
  | "image_not_verified"
  | "thumbnail_invalid"
  | "link_not_allowed"
  | "gallery_invalid"
  | "video_invalid"
  | "block_invalid"
  | "body_invalid";

export type BodyRefusal = {
  reason: BodyRefusalReason;
  /** 0-based place in the body that was sent; absent for the body as a whole. */
  blockIndex?: number;
  /** 0-based place in a gallery. */
  itemIndex?: number;
};

export type BodyRefusalMessages = {
  intro: string;
  /** `{position}`, `{reason}`. */
  block: string;
  /** `{position}`, `{name}`, `{reason}`. */
  card: string;
  /** `{item}`. */
  item: string;
  /** `{count}`. */
  more: string;
  reasons: Record<BodyRefusalReason, string>;
};

/** What the screen knows about the block at an index of the body that was sent. */
export type RefusedBlock = { position: number; name?: string };

const MEDIA_REASONS: Readonly<Record<string, BodyRefusalReason>> = {
  raw_url_not_allowed: "image_by_address",
  media_object_id_missing_or_malformed: "image_reference_invalid",
  media_object_not_verified: "image_not_verified",
  thumbnail_id_malformed: "thumbnail_invalid",
  thumbnail_not_verified: "thumbnail_invalid"
};

const VIDEO_FIELDS =
  /^\.(provider|videoId|title|caption|thumbnailMediaObjectId|durationSeconds|sourceLabel)$/;

/** At most this many are spelled out; the rest are counted. */
const LISTED = 3;

function fromPath(field: string): BodyRefusal | null {
  if (field === "bodyPortableText") return { reason: "body_invalid" };

  const match = /^bodyPortableText\[(\d+)\](.*)$/.exec(field);
  if (!match) return null;

  const blockIndex = Number(match[1]);
  const rest = match[2]!;
  const item = /^\.items\[(\d+)\]/.exec(rest);

  if (item) {
    return {
      reason: "gallery_invalid",
      blockIndex,
      itemIndex: Number(item[1])
    };
  }
  if (rest === ".items") return { reason: "gallery_invalid", blockIndex };
  if (/^\.markDefs\[\d+\]\.href$/.test(rest)) {
    return { reason: "link_not_allowed", blockIndex };
  }
  if (VIDEO_FIELDS.test(rest)) return { reason: "video_invalid", blockIndex };

  return { reason: "block_invalid", blockIndex };
}

/** The refusals that are about the body, one per block, item and reason. */
export function readBodyRefusals(
  fieldErrors: readonly ApiFieldError[]
): BodyRefusal[] {
  const found = new Map<string, BodyRefusal>();

  for (const error of fieldErrors) {
    const reason = error.reason ? MEDIA_REASONS[error.reason] : undefined;
    const refusal =
      reason && error.field === "bodyPortableText"
        ? {
            reason,
            blockIndex: error.blockIndex,
            itemIndex: error.itemIndex
          }
        : fromPath(error.field);

    if (!refusal) continue;
    found.set(
      `${refusal.blockIndex}/${refusal.itemIndex}/${refusal.reason}`,
      refusal
    );
  }

  return [...found.values()];
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (all, key) => values[key] ?? all);
}

export function describeBodyRefusals(
  refusals: readonly BodyRefusal[],
  messages: BodyRefusalMessages,
  blockAt: (blockIndex: number) => RefusedBlock | null
): string {
  // Every block is looked up, also the ones that are only counted, so that the
  // screen can mark all of them.
  const lines = refusals.map(({ reason, blockIndex, itemIndex }) => {
    const block = blockIndex === undefined ? null : blockAt(blockIndex);
    const detail = messages.reasons[reason];
    const text =
      itemIndex === undefined
        ? detail
        : `${fill(messages.item, { item: String(itemIndex + 1) })}: ${detail}`;

    if (!block) return text;

    return fill(block.name ? messages.card : messages.block, {
      position: String(block.position),
      name: block.name ?? "",
      reason: text
    });
  });

  const listed = lines.slice(0, LISTED);
  if (lines.length > LISTED) {
    listed.push(fill(messages.more, { count: String(lines.length - LISTED) }));
  }

  return [messages.intro, ...listed].join(" ");
}
