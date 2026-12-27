/**
 * The one outbound HTTP seam for WhatsApp adapters (Issue #963). Every network
 * call goes through `ssrfSafeFetch`, never bare `fetch`: the destination is a
 * deployment-configured URL and the worker holds a database connection.
 *
 * The seam is a TYPE so tests drive an adapter without network access and
 * without defeating the guard (a test that had to would test a different path
 * than production runs). The timeout is TOTAL wall-clock including the body
 * read, which is the `withTimeout` bound ADR-0133 section 5.3 asks for.
 */
import { ssrfSafeFetch } from "../../../lib/auth/ssrf-guard";
import {
  classifyProviderCall,
  type OutcomeKind
} from "../../../lib/integration/provider-outcome";

export type WhatsappHttpRequest = {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  /**
   * Redirects followed. Omitted: the guard's default. A provider whose request
   * carries a credential header sets `0`: a redirect is refused rather than
   * followed, so the credential is never forwarded to another host (the guard
   * re-sends the request headers on every hop). Issue #1142.
   */
  maxRedirects?: number;
};

export type WhatsappHttpResult =
  { ok: true; status: number; body: string } | { ok: false; reason: string };

export type WhatsappHttpClient = (
  url: string,
  request: WhatsappHttpRequest
) => Promise<WhatsappHttpResult>;

/**
 * Files (Issue #2342): bytes instead of text, and never a redirect. Apart from
 * {@link WhatsappHttpClient}, so that a message body stays a string everywhere.
 */
export type WhatsappMediaHttpClient = (
  url: string,
  request: {
    method: "POST" | "DELETE";
    headers: Record<string, string>;
    body?: Uint8Array;
    timeoutMs: number;
  }
) => Promise<WhatsappHttpResult>;

/**
 * Files people sent (Issue #2359): bytes come back, up to a limit the caller
 * sets, and never through a redirect. `reason` is the guard's own word.
 */
export type WhatsappDownloadClient = (
  url: string,
  request: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
  }
) => Promise<
  | { ok: true; status: number; bytes: Uint8Array }
  | { ok: false; reason: string }
>;

const MAX_RESPONSE_BYTES = 64 * 1024;

/** A non-2xx is a RESPONSE (adapters map it); only a guard denial or network error is `ok: false`. */
export const defaultWhatsappHttpClient: WhatsappHttpClient = async (
  url,
  request
) => {
  const result = await ssrfSafeFetch(url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    timeoutMs: request.timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    ...(request.maxRedirects !== undefined
      ? { maxRedirects: request.maxRedirects }
      : {})
  });

  if (!result.ok) {
    return { ok: false, reason: `outbound request refused: ${result.reason}` };
  }

  return {
    ok: true,
    status: result.response.status,
    body: await result.response.text()
  };
};

export const defaultWhatsappMediaHttpClient: WhatsappMediaHttpClient = async (
  url,
  request
) => {
  const result = await ssrfSafeFetch(url, {
    ...request,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    maxRedirects: 0
  });

  return result.ok
    ? {
        ok: true,
        status: result.response.status,
        body: await result.response.text()
      }
    : { ok: false, reason: `outbound request refused: ${result.reason}` };
};

export const defaultWhatsappDownloadClient: WhatsappDownloadClient = async (
  url,
  { headers, timeoutMs, maxBytes }
) => {
  const result = await ssrfSafeFetch(url, {
    headers,
    timeoutMs,
    maxResponseBytes: maxBytes,
    maxRedirects: 0
  });

  return result.ok
    ? {
        ok: true,
        status: result.response.status,
        bytes: new Uint8Array(await result.response.arrayBuffer())
      }
    : { ok: false, reason: result.reason };
};

/** Why the guard refused or could not start the request: it never left this host. */
const NEVER_LEFT_THIS_HOST: ReadonlySet<string> = new Set([
  "dns_resolution_failed",
  "blocked_address",
  "scheme_not_allowed",
  "credentials_in_url"
]);

/**
 * What a transport failure proves (Issue #2324). Only a reason that shows the
 * request never left is `not_sent`; a time-out, a reset, an oversized answer or
 * a reason this list does not know is `unknown`.
 */
export function transportOutcome(reason: string): OutcomeKind {
  const detail = reason.slice(reason.lastIndexOf(":") + 1).trim();

  return classifyProviderCall(
    NEVER_LEFT_THIS_HOST.has(detail)
      ? { kind: "not_sent_proven", cause: "dns_failure" }
      : {
          kind: "transport_error_after_send_possible",
          cause: "connection_reset"
        }
  ).kind;
}

/** What a non-2xx answer proves (Issue #2324). */
export function httpFailureOutcome(status: number): OutcomeKind {
  return classifyProviderCall({ kind: "http", status }).kind;
}

/**
 * Provider replies can echo the recipient. Error text is stored, logged and
 * shown on the admin screen, so any run of 7+ digits and any business-scoped
 * user id, also a parent one, is replaced first (Issue #2347).
 */
export function scrubProviderText(text: string, maxLength = 300): string {
  return text
    .replace(/\b[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{6,128}\b/g, "[user id]")
    .replace(/\+?\d[\d\s-]{5,}\d/g, "[number]")
    .slice(0, maxLength);
}
