/**
 * What a file with a WhatsApp reply may be (Issue #2342). Pure.
 *
 * The limits for pictures are Meta's. Meta takes documents up to 100 MB; ours is
 * 16 MB, because the dispatcher holds the whole file in memory.
 */
import type {
  WhatsappAttachmentInput,
  WhatsappAttachmentMimeType
} from "../../_shared/whatsapp-attachment-contract";

const MB = 1024 * 1024;

/** Meta's limit for the text under a file. */
export const WHATSAPP_CAPTION_MAX_LENGTH = 1024;

const TYPES: Record<
  WhatsappAttachmentMimeType,
  { maxBytes: number; extensions: readonly string[]; signature: number[] }
> = {
  "application/pdf": {
    maxBytes: 16 * MB,
    extensions: ["pdf"],
    signature: [0x25, 0x50, 0x44, 0x46, 0x2d]
  },
  "image/jpeg": {
    maxBytes: 5 * MB,
    extensions: ["jpg", "jpeg"],
    signature: [0xff, 0xd8, 0xff]
  },
  "image/png": {
    maxBytes: 5 * MB,
    extensions: ["png"],
    signature: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  }
};

const KEYS = [
  "displayName",
  "mimeType",
  "reference",
  "scannedClean",
  "sha256",
  "sizeBytes",
  "source"
];
const REFERENCE = /^[A-Za-z0-9._:-]{1,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** Control and format characters (a right-to-left mark can hide an extension), separators, and lone surrogates. */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/u;

/** Checks the caller's value as untrusted input. Whether the source is declared is the caller's check. */
export function isValidWhatsappAttachment(
  value: unknown
): value is WhatsappAttachmentInput {
  if (typeof value !== "object" || value === null) return false;

  const input = value as Record<string, unknown>;

  if (Object.keys(input).sort().join() !== KEYS.join()) return false;

  const { mimeType, displayName, sizeBytes, reference, sha256 } = input;

  if (
    typeof mimeType !== "string" ||
    !Object.hasOwn(TYPES, mimeType) ||
    typeof displayName !== "string" ||
    typeof sizeBytes !== "number" ||
    typeof reference !== "string" ||
    typeof sha256 !== "string" ||
    typeof input.source !== "string"
  ) {
    return false;
  }

  const type = TYPES[mimeType as WhatsappAttachmentMimeType];
  const extension = /[^.\s].*\.([a-z]+)$/i.exec(displayName)?.[1];

  return (
    input.scannedClean === true &&
    Number.isInteger(sizeBytes) &&
    sizeBytes >= 1 &&
    sizeBytes <= type.maxBytes &&
    REFERENCE.test(reference) &&
    SHA256.test(sha256) &&
    // PostgreSQL counts code points, so the limit does too.
    [...displayName].length <= 200 &&
    displayName.trim() === displayName &&
    !UNSAFE_NAME.test(displayName) &&
    extension !== undefined &&
    type.extensions.includes(extension.toLowerCase())
  );
}

/** Whether the bytes are the file that was queued: size, then type by content, then hash. */
export function matchesWhatsappAttachment(
  bytes: Uint8Array,
  expected: { mimeType: string; sizeBytes: number; sha256: string }
): boolean {
  const type = TYPES[expected.mimeType as WhatsappAttachmentMimeType];

  return (
    type !== undefined &&
    bytes.byteLength === expected.sizeBytes &&
    type.signature.every((byte, index) => bytes[index] === byte) &&
    new Bun.CryptoHasher("sha256").update(bytes).digest("hex") ===
      expected.sha256
  );
}
