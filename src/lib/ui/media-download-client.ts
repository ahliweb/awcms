/**
 * The browser half of downloading a PRIVATE media object (ADR-0186 slice S4).
 *
 * The server half is `POST /api/v1/media/objects/{id}/download-url` (slice S2):
 * under `media_library.media.download` it answers a short-lived presigned GET
 * whose signature fixes `response-content-disposition: attachment`. What this
 * file does with that answer is small on purpose, because everything about it
 * is a bearer link:
 *
 * - **The link is used once and not kept.** It is handed to a throwaway anchor
 *   that is clicked and removed in the same tick. It is never written to the
 *   page, a `data-*` attribute, `sessionStorage`, a console line or an error
 *   message, so a shared screenshot, a DOM dump or a bug report cannot carry
 *   it. A failure reports a FIXED category, never the response.
 * - **Only `https:` is followed.** The URL comes from our own endpoint, but a
 *   `javascript:` or `data:` value would run in the admin origin if the response
 *   were ever wrong, and a plain `http:` link would carry a bearer signature in
 *   the clear, so anything else is refused here rather than trusted. The link
 *   is a presigned GET on R2's S3 endpoint, which is always `https:` (audit L5
 *   of PR #1903).
 * - **No `Idempotency-Key`.** The call changes no resource state and a replay
 *   mints a new short-lived link by design (ADR-0186 section 6); the page's own
 *   mutations (restore, purge, rights) carry one, this does not.
 * - **The UI is only a hint.** Hiding the button from someone without
 *   `media.download` is UX; the endpoint decides (`authorizeInTransaction`),
 *   and a refusal here is shown as such, not worked around.
 *
 * The DOM and the network are injected so the sequence and the error mapping can
 * be driven in a plain unit test (`tests/media-download-client.test.ts`).
 */
import { sendJsonForData } from "./admin-form-client";

/** The fixed categories a failed download is reported as. Never the response. */
export type DownloadFailureKind =
  /** 403: the caller does not hold `media.download` (or a step-up is needed). */
  | "denied"
  /** 404: missing, another tenant's, soft-deleted or not yet verified (one answer). */
  | "not_found"
  /** 409: the object is public; it has its own URL and nothing to mint. */
  | "not_private"
  /** 429: the per-principal or per-object limit. */
  | "rate_limited"
  /** 503: this deployment has no ready private bucket. */
  | "unavailable"
  /** Anything else, including a network failure or an unusable link. */
  | "failed";

export type DownloadOutcome =
  { ok: true } | { ok: false; kind: DownloadFailureKind };

export type MintResult = {
  ok: boolean;
  data: { url?: unknown } | null;
  errorCode: string | null;
};

export type DownloadDeps = {
  /** Calls the mint endpoint; the real one is {@link browserMint}. */
  mint(objectId: string): Promise<MintResult>;
  /** Starts the download from a validated link; the real one is {@link browserStart}. */
  start(url: string): void;
};

/**
 * `true` only for a string that starts with `https://`: a bearer link is never
 * followed in the clear, and `javascript:`, `data:`, `blob:`, relative and
 * scheme-relative values all fail the prefix.
 */
export function isFollowableDownloadUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://");
}

/** The endpoint's error codes and the fixed category each is worded as; anything else is `failed`. */
const KIND_BY_CODE: Record<string, DownloadFailureKind> = {
  ACCESS_DENIED: "denied",
  STEP_UP_REQUIRED: "denied",
  MFA_ENROLMENT_REQUIRED: "denied",
  RESOURCE_NOT_FOUND: "not_found",
  MEDIA_NOT_PRIVATE: "not_private",
  RATE_LIMITED: "rate_limited",
  MEDIA_PRIVATE_UNAVAILABLE: "unavailable"
};

export function classifyDownloadFailure(
  errorCode: string | null
): DownloadFailureKind {
  return (errorCode && KIND_BY_CODE[errorCode]) || "failed";
}

/**
 * Mints a link and starts the download. Never throws, and never returns or
 * stores the link: the caller learns only whether it worked and, if not, which
 * fixed category to word.
 */
export async function downloadPrivateObject(
  objectId: string,
  deps: DownloadDeps
): Promise<DownloadOutcome> {
  try {
    const minted = await deps.mint(objectId);
    const url = minted.data?.url;

    if (!minted.ok) {
      return { ok: false, kind: classifyDownloadFailure(minted.errorCode) };
    }

    if (!isFollowableDownloadUrl(url)) return { ok: false, kind: "failed" };

    deps.start(url);

    return { ok: true };
  } catch {
    return { ok: false, kind: "failed" };
  }
}

/** What the page words, one fixed sentence per outcome. */
export type DownloadMessages = Record<DownloadFailureKind, string> & {
  busy: string;
  started: string;
};

/**
 * The server-translated sentences arrive as `data-msg-download-*` attributes (a
 * client script cannot translate: the catalogue is a server module, and a second
 * copy of each sentence here would ship every English string twice). A missing
 * attribute degrades to this one short fallback, never to an empty message. None
 * carries the response, the link or the object's name.
 */
const FALLBACK = "Download failed.";

/** Each message and the `data-msg-download-*` attribute (as a `dataset` key) it comes from. */
const MESSAGE_KEYS = {
  busy: "msgDownloadBusy",
  started: "msgDownloadStarted",
  denied: "msgDownloadDenied",
  not_found: "msgDownloadNotFound",
  not_private: "msgDownloadNotPrivate",
  rate_limited: "msgDownloadRateLimited",
  unavailable: "msgDownloadUnavailable",
  failed: "msgDownloadFailed"
} as const;

export function readDownloadMessages(
  dataset: DOMStringMap | undefined
): DownloadMessages {
  const messages = {} as DownloadMessages;

  for (const name of Object.keys(MESSAGE_KEYS) as (keyof DownloadMessages)[]) {
    const value = dataset?.[MESSAGE_KEYS[name]];

    messages[name] = value && value.trim() ? value : FALLBACK;
  }

  return messages;
}

/** The real mint call: a bodyless POST through the shared envelope helper. */
export function browserMint(objectId: string): Promise<MintResult> {
  return sendJsonForData<{ url?: unknown }>(
    "POST",
    `/api/v1/media/objects/${encodeURIComponent(objectId)}/download-url`
  );
}

/**
 * The real start: a throwaway anchor, clicked and removed in the same tick. The
 * signature fixes `Content-Disposition: attachment`, so the browser saves the
 * file and the admin page stays where it is. `rel` keeps the opener out of it.
 */
export function browserStart(url: string): void {
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.rel = "noopener noreferrer";
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export function browserDownloadDeps(): DownloadDeps {
  return { mint: browserMint, start: browserStart };
}
