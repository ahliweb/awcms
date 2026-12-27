/**
 * What a module may ask for when it wants a file somebody sent (Issue #2359).
 * Pure.
 */
import type { RequestWhatsappInboundMediaInput } from "../../_shared/ports/whatsapp-delivery-port";
import type { WhatsappMediaMimeType } from "../../_shared/whatsapp-media-contract";
import { isBusinessScopedUserId } from "./meta-cloud-policy";
import { isWhatsappRecordId } from "./whatsapp-record-id";
import {
  normalizePhoneNumber,
  type RecipientValue
} from "./whatsapp-recipient";

/** Every picture, voice note and video Meta takes. Meta's documents may be larger; those are not fetched. */
export const WHATSAPP_MEDIA_MAX_BYTES = 16 * 1024 * 1024;
/** Meta: "Media IDs in webhooks expire after 7 days." */
export const WHATSAPP_MEDIA_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long a request waits after each of its five attempts, in minutes: about 15
 * hours, so that half a day without Meta loses no file. After the fifth, the
 * next run tells the module `not_fetched`.
 */
export const WHATSAPP_MEDIA_RETRY_MINUTES = [2, 20, 180, 720, 2] as const;
/** Files one tenant may have waiting. */
export const WHATSAPP_MEDIA_MAX_WAITING = 1000;

const KEYS = new Set([
  "tenantId",
  "receiver",
  "reference",
  "accountId",
  "mediaId",
  "sha256",
  "sender",
  "sentAt",
  "maxBytes"
]);
const REFERENCE = /^[A-Za-z0-9._:-]{1,200}$/;
const MEDIA_ID = /^\d{1,40}$/;

/** 64 lower-case hex characters, from that or from the base64 form Meta's webhooks show. */
function readSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (/^[0-9a-f]{64}$/.test(value)) return value;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return null;

  return Buffer.from(value, "base64").toString("hex");
}

function readSender(value: unknown): RecipientValue | null {
  if (typeof value !== "object" || value === null) return null;

  const { kind, ...rest } = value as Record<string, unknown>;

  if (Object.keys(rest).length !== 1) return null;

  if (kind === "user_id") {
    return typeof rest.userId === "string" &&
      isBusinessScopedUserId(rest.userId)
      ? { kind, value: rest.userId }
      : null;
  }

  if (kind !== "phone" || typeof rest.e164 !== "string") return null;

  const phone = normalizePhoneNumber(rest.e164, undefined);

  return phone.valid && phone.e164 === rest.e164
    ? { kind, value: phone.e164 }
    : null;
}

export type WhatsappMediaRequest = {
  receiver: string;
  reference: string;
  accountId: string;
  mediaId: string;
  sha256: string;
  sender: RecipientValue;
  maxBytes: number;
  expiresAt: Date;
};

/** Reads the caller's value as untrusted input: most of it was copied from a webhook. `null` when anything is off. */
export function readWhatsappMediaRequest(
  input: RequestWhatsappInboundMediaInput,
  now: Date
): WhatsappMediaRequest | null {
  const { receiver, reference, accountId, mediaId, sentAt } =
    input as unknown as Record<string, unknown>;
  const sha256 = readSha256(input.sha256);
  const sender = readSender(input.sender);
  const maxBytes = input.maxBytes ?? WHATSAPP_MEDIA_MAX_BYTES;

  if (
    Object.keys(input).some((key) => !KEYS.has(key)) ||
    typeof receiver !== "string" ||
    typeof reference !== "string" ||
    !REFERENCE.test(reference) ||
    !isWhatsappRecordId(accountId) ||
    typeof mediaId !== "string" ||
    !MEDIA_ID.test(mediaId) ||
    sha256 === null ||
    sender === null ||
    !(sentAt instanceof Date) ||
    Number.isNaN(sentAt.getTime()) ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > WHATSAPP_MEDIA_MAX_BYTES
  ) {
    return null;
  }

  return {
    receiver,
    reference,
    accountId,
    mediaId,
    sha256,
    sender,
    maxBytes,
    // A clock that runs ahead must not make the request live longer.
    expiresAt: new Date(
      Math.min(sentAt.getTime(), now.getTime()) + WHATSAPP_MEDIA_LIFETIME_MS
    )
  };
}

const SIGNATURES: readonly [string, WhatsappMediaMimeType][] = [
  ["%PDF-", "application/pdf"],
  ["\xff\xd8\xff", "image/jpeg"],
  ["\x89PNG\r\n\x1a\n", "image/png"],
  ["OggS", "audio/ogg"],
  ["#!AMR", "audio/amr"],
  ["ID3", "audio/mpeg"]
];

/** The brand an MP4 file names first. Others (HEIC and AVIF pictures, QuickTime) are not handed over. */
const MP4_BRANDS: readonly [RegExp, WhatsappMediaMimeType][] = [
  [/^M4[AB] $/, "audio/mp4"],
  [/^3g[p2][0-9a-z]$/, "video/3gpp"],
  [/^(iso[m2-9]|mp4[12]|avc1|M4V |MSNV|dash)$/, "video/mp4"]
];

/**
 * The type of a file, from fixed places in its first bytes. It does not open the
 * file: a file with these bytes may still be broken or harmful.
 */
export function detectWhatsappMediaType(
  bytes: Uint8Array
): WhatsappMediaMimeType | null {
  const head = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  const known = SIGNATURES.find(([start]) => head.startsWith(start));

  if (known) return known[1];

  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "image/webp";

  if (head.slice(4, 8) === "ftyp") {
    const brand = head.slice(8);

    return MP4_BRANDS.find(([form]) => form.test(brand))?.[1] ?? null;
  }

  // Audio frames start with eleven set bits; the next ones name the format.
  const [first, second = 0, third = 0] = bytes;

  if (first !== 0xff || bytes.byteLength < 4) return null;
  if ((second & 0xf6) === 0xf0) return "audio/aac";

  const isLayer3 = (second & 0xe6) === 0xe2;
  const isKnownVersion = (second & 0x18) !== 0x08;
  const isValidRate = (third & 0xf0) !== 0xf0 && (third & 0x0c) !== 0x0c;

  return isLayer3 && isKnownVersion && isValidRate ? "audio/mpeg" : null;
}
