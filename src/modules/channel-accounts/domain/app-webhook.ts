/**
 * App-level webhook signatures and envelopes (Issue #2332, ADR-0148 I9): what
 * Meta (Facebook Page, Instagram) and TikTok sign, and which account each part
 * of a delivery names. Pure: no I/O, no clock, no secret kept.
 *
 * Read from the providers' documentation on 26 December 2026, NOT tried against
 * a real app:
 *
 * - Meta: `X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 of the raw bytes
 *   with the app secret. `object` is `page` or `instagram`; `entry[].id` is the
 *   account, and entries of several accounts can arrive together.
 * - TikTok: `TikTok-Signature: t=<unix seconds>,s=<hex>`, HMAC-SHA256 of
 *   `<t>.<raw bytes>` with the app secret. `user_openid` is the account; one
 *   delivery names one.
 */
import { createHmac } from "node:crypto";

export const APP_WEBHOOK_ACCOUNT_KINDS = {
  facebook: "page",
  instagram: "professional_account",
  tiktok: "business_account"
} as const;

export type AppWebhookProvider = keyof typeof APP_WEBHOOK_ACCOUNT_KINDS;

export function isAppWebhookProvider(
  value: string
): value is AppWebhookProvider {
  return Object.hasOwn(APP_WEBHOOK_ACCOUNT_KINDS, value);
}

/** How far TikTok's signed time may lie from ours, in either direction. */
export const APP_WEBHOOK_TIME_WINDOW_SECONDS = 300;

const META_OBJECTS = { facebook: "page", instagram: "instagram" } as const;

const META_SECRET = /^[A-Za-z0-9]{16,128}$/;
/** TikTok documents no alphabet, so any printable ASCII without a space. */
const TIKTOK_SECRET = /^[\x21-\x7e]{16,128}$/;

/** Shape only: whether it is the RIGHT secret shows when a delivery verifies. */
export function isAppSecretShape(
  provider: AppWebhookProvider,
  secret: string
): boolean {
  return (provider === "tiktok" ? TIKTOK_SECRET : META_SECRET).test(secret);
}

const META_SIGNATURE = /^sha256=([0-9a-f]{64})$/;
const TIKTOK_SIGNATURE = /^t=([0-9]{1,12}),s=([0-9a-f]{64})$/;
const NO_DIGEST = "0".repeat(64);

export type PresentedAppSignature = {
  /** `false`: the header is missing or not in the provider's form. */
  wellFormed: boolean;
  /** Lower-case hex. All zeros when malformed, so a comparison still runs. */
  digest: string;
  /** Unix seconds the provider signed; `null` for Meta, which signs no time. */
  signedAt: number | null;
  /** What was signed in front of the body. */
  prefix: string;
};

export function readAppSignature(
  provider: AppWebhookProvider,
  header: string | null
): PresentedAppSignature {
  const value = (header ?? "").trim();

  if (provider !== "tiktok") {
    const meta = META_SIGNATURE.exec(value);

    return {
      wellFormed: meta !== null,
      digest: meta?.[1] ?? NO_DIGEST,
      signedAt: null,
      prefix: ""
    };
  }

  const tiktok = TIKTOK_SIGNATURE.exec(value);

  return {
    wellFormed: tiktok !== null,
    digest: tiktok?.[2] ?? NO_DIGEST,
    signedAt: tiktok ? Number(tiktok[1]) : null,
    prefix: `${tiktok?.[1] ?? "0"}.`
  };
}

export function computeAppSignature(
  secret: string,
  prefix: string,
  rawBody: Uint8Array
): string {
  return createHmac("sha256", secret)
    .update(prefix, "utf8")
    .update(rawBody)
    .digest("hex");
}

/** One part of a delivery and the account it names (`null`: it names none). */
export type AppWebhookPart = {
  externalId: string | null;
  payload: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Splits a VERIFIED body by account. `null`: not JSON, or not the provider's
 * envelope. A Meta body about another object (an Instagram delivery on a Page
 * subscription) keeps its parts, each naming no account, so all are dropped
 * and counted.
 */
export function splitAppWebhookBody(
  provider: AppWebhookProvider,
  rawBody: Uint8Array
): AppWebhookPart[] | null {
  let body: unknown;

  try {
    body = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(rawBody)
    );
  } catch {
    return null;
  }

  if (!isRecord(body)) return null;

  if (provider === "tiktok") {
    return typeof body.user_openid === "string"
      ? [{ externalId: body.user_openid, payload: body }]
      : null;
  }

  if (typeof body.object !== "string" || !Array.isArray(body.entry)) {
    return null;
  }

  const sameObject = body.object === META_OBJECTS[provider];

  return body.entry.map((entry: unknown) => ({
    externalId:
      sameObject && isRecord(entry) && typeof entry.id === "string"
        ? entry.id
        : null,
    payload: isRecord(entry) ? entry : {}
  }));
}
