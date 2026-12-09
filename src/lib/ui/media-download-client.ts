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

/** `true` only for an absolute `https:` URL: a bearer link is never followed in the clear. */
export function isFollowableDownloadUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;

  try {
    const url = new URL(value);

    return url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Maps the endpoint's error code to the fixed category the page words. */
export function classifyDownloadFailure(
  errorCode: string | null
): DownloadFailureKind {
  switch (errorCode) {
    case "ACCESS_DENIED":
    case "FORBIDDEN":
    case "STEP_UP_REQUIRED":
    case "MFA_ENROLMENT_REQUIRED":
      return "denied";
    case "RESOURCE_NOT_FOUND":
      return "not_found";
    case "MEDIA_NOT_PRIVATE":
      return "not_private";
    case "RATE_LIMITED":
      return "rate_limited";
    case "MEDIA_PRIVATE_UNAVAILABLE":
      return "unavailable";
    default:
      return "failed";
  }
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
  let minted: MintResult;

  try {
    minted = await deps.mint(objectId);
  } catch {
    return { ok: false, kind: "failed" };
  }

  if (!minted.ok) {
    return { ok: false, kind: classifyDownloadFailure(minted.errorCode) };
  }

  const url = minted.data?.url;

  if (!isFollowableDownloadUrl(url)) {
    return { ok: false, kind: "failed" };
  }

  try {
    deps.start(url);
  } catch {
    return { ok: false, kind: "failed" };
  }

  return { ok: true };
}

/** What the page words, one fixed sentence per outcome. */
export type DownloadMessages = Record<DownloadFailureKind, string> & {
  busy: string;
  started: string;
};

/**
 * English fallbacks. The page passes the SERVER-translated sentences down as
 * `data-msg-download-*` attributes (a client script cannot translate: the
 * catalogue is a server module), and these are what a missing attribute degrades
 * to, so a wiring slip shows readable English rather than an empty message.
 * None carries the response, the link or the object's name.
 */
export const DEFAULT_DOWNLOAD_MESSAGES: DownloadMessages = {
  busy: "Preparing…",
  started:
    "The download has started. The link is short-lived and is not kept on this page.",
  denied:
    "You do not have permission to download private media (media_library.media.download).",
  not_found:
    "This object is not available for download. It may have been deleted, or it is not verified yet.",
  not_private:
    "This object is public and has its own address, so there is nothing to download through a private link.",
  rate_limited:
    "Too many download links were requested. Try again in a minute.",
  unavailable:
    "Private media is not available on this deployment. This needs an administrator.",
  failed: "Could not create the download link. Please try again."
};

/** Reads the messages off a `dataset`, falling back per key to the English default. */
export function readDownloadMessages(
  dataset: DOMStringMap | undefined
): DownloadMessages {
  const pick = (value: string | undefined, fallback: string): string =>
    typeof value === "string" && value.trim().length > 0 ? value : fallback;
  const d = DEFAULT_DOWNLOAD_MESSAGES;

  return {
    busy: pick(dataset?.msgDownloadBusy, d.busy),
    started: pick(dataset?.msgDownloadStarted, d.started),
    denied: pick(dataset?.msgDownloadDenied, d.denied),
    not_found: pick(dataset?.msgDownloadNotFound, d.not_found),
    not_private: pick(dataset?.msgDownloadNotPrivate, d.not_private),
    rate_limited: pick(dataset?.msgDownloadRateLimited, d.rate_limited),
    unavailable: pick(dataset?.msgDownloadUnavailable, d.unavailable),
    failed: pick(dataset?.msgDownloadFailed, d.failed)
  };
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
