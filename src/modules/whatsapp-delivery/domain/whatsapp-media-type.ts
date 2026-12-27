/**
 * The type of a file somebody sent, from its bytes (Issue #2359). Pure, and a
 * file of its own: the job that fetches files must not import what reads the
 * recipient hash key.
 */
import type { WhatsappMediaMimeType } from "../../_shared/whatsapp-media-contract";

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
