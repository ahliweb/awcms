/**
 * Fetches one file somebody sent from Meta (Issue #2359): ask for its address,
 * then download it. Meta's page "Media" was read on 27 December 2026.
 *
 * Both requests carry the token of the number, so where they go is decided HERE:
 * the Graph host, and one file host compared as a whole name before the token is
 * attached. Neither is configurable, and no redirect is followed.
 */
import { recordProviderHttpStatusClass } from "../../../lib/observability/provider-http-class";
import { AUTH_CODES, RATE_LIMIT_CODES } from "./meta-cloud-provider";
import {
  defaultWhatsappDownloadClient,
  type WhatsappDownloadClient
} from "./whatsapp-http-client";

/** Not promised by Meta's page, only shown in its examples. If it changes, every file ends as `refused`. */
const FILE_HOST = "lookaside.fbsbx.com";
/** Our request is wrong for this file: unknown, deleted, or not sent to this number. */
const UNKNOWN_MEDIA_CODE = 100;
const MAX_LOOKUP_BYTES = 64 * 1024;
const LOOKUP_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** All the time {@link fetchMetaMedia} can take: two rounds. */
export const META_MEDIA_FETCH_MAX_MS =
  2 * (LOOKUP_TIMEOUT_MS + DOWNLOAD_TIMEOUT_MS);

export type MetaMediaResult =
  | { kind: "file"; bytes: Uint8Array }
  | { kind: "failed"; reason: "expired" | "too_large" | "refused" }
  /** Says nothing about the file: somebody may connect the number again. */
  | { kind: "token_rejected" }
  /** May be better later. */
  | { kind: "unavailable" };

export function isMetaFileAddress(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;

  const { protocol, hostname, port, username, password } = new URL(value);

  return (
    protocol === "https:" &&
    hostname === FILE_HOST &&
    port === "" &&
    username === "" &&
    password === ""
  );
}

function readJson(bytes: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));

    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readLookupError(status: number, bytes: Uint8Array): MetaMediaResult {
  const { error } = readJson(bytes);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const isOneOf = (codes: ReadonlySet<number>) =>
    typeof code === "number" && codes.has(code);

  if (status >= 500 || status === 429 || isOneOf(RATE_LIMIT_CODES)) {
    return { kind: "unavailable" };
  }
  if (status === 401 || status === 403 || isOneOf(AUTH_CODES)) {
    return { kind: "token_rejected" };
  }

  return status === 404 || code === UNKNOWN_MEDIA_CODE
    ? { kind: "failed", reason: "expired" }
    : { kind: "unavailable" };
}

export async function fetchMetaMedia(input: {
  mediaId: string;
  phoneNumberId: string;
  accessToken: string;
  apiVersion: string;
  maxBytes: number;
  /** For the count of failed answers only. */
  metricKey: string;
  http?: WhatsappDownloadClient;
}): Promise<MetaMediaResult> {
  const http = input.http ?? defaultWhatsappDownloadClient;
  const get = async (url: string, maxBytes: number, timeoutMs: number) => {
    const answer = await http(url, {
      headers: { Authorization: `Bearer ${input.accessToken}` },
      maxBytes,
      timeoutMs
    });

    if (answer.ok)
      recordProviderHttpStatusClass(input.metricKey, answer.status);

    return answer;
  };
  // With the number in the question, Meta answers only for a file sent to it.
  const lookupUrl = `https://graph.facebook.com/${input.apiVersion}/${input.mediaId}?phone_number_id=${input.phoneNumberId}`;

  // An address lives five minutes; Meta says to ask for a new one, once.
  for (let round = 1; round <= 2; round += 1) {
    const lookup = await get(lookupUrl, MAX_LOOKUP_BYTES, LOOKUP_TIMEOUT_MS);

    if (!lookup.ok) return { kind: "unavailable" };
    if (lookup.status !== 200) {
      return readLookupError(lookup.status, lookup.bytes);
    }

    const { url, file_size: size } = readJson(lookup.bytes);

    if (typeof url !== "string") return { kind: "unavailable" };
    if (typeof size === "number" && size > input.maxBytes) {
      return { kind: "failed", reason: "too_large" };
    }
    if (!isMetaFileAddress(url)) return { kind: "failed", reason: "refused" };

    const file = await get(url, input.maxBytes, DOWNLOAD_TIMEOUT_MS);

    if (!file.ok) {
      switch (file.reason) {
        case "response_too_large":
          return { kind: "failed", reason: "too_large" };
        case "too_many_redirects":
          return { kind: "failed", reason: "refused" };
        default:
          return { kind: "unavailable" };
      }
    }
    if (file.status === 200) return { kind: "file", bytes: file.bytes };
    if (file.status !== 404) break;
  }

  return { kind: "unavailable" };
}
