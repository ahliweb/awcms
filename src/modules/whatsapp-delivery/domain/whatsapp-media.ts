/**
 * What a module may ask for when it wants a file somebody sent (Issue #2359).
 * Pure.
 */
import type { RequestWhatsappInboundMediaInput } from "../../_shared/ports/whatsapp-delivery-port";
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
/**
 * Meta states no form for either value. Every example on its pages is a number
 * and a base64 hash (read on 27 December 2026):
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/image
 * and `/audio` and `/document` beside it. An id of another form is refused.
 */
const MEDIA_ID = /^\d{1,40}$/;

/** 64 lower-case hex characters, from that or from the base64 form of the webhook. */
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
  const { tenantId, receiver, reference, accountId, mediaId, sentAt } =
    input as unknown as Record<string, unknown>;
  const sha256 = readSha256(input.sha256);
  const sender = readSender(input.sender);
  const maxBytes = input.maxBytes ?? WHATSAPP_MEDIA_MAX_BYTES;

  if (
    Object.keys(input).some((key) => !KEYS.has(key)) ||
    !isWhatsappRecordId(tenantId) ||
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
