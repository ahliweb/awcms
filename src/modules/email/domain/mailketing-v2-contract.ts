/**
 * Mailketing REST API v2 contract (Issue #1159, ADR-0151 §1). Pure — no I/O, no
 * `process.env` reads; the adapter
 * (`../infrastructure/mailketing-v2-provider.ts`) and `scripts/validate-env.ts`
 * both import from here so the validator and the runtime cannot disagree.
 *
 * ## Provenance and what is NOT verified
 *
 * Built from the documented contract (ADR-0151 §Context, official docs
 * v2.0.2): header auth (scheme configurable, see
 * `resolveMailketingV2AuthScheme`), `POST /api/v2/send` with JSON, response
 * `{ success, data: { message_id } }`, statuses 401/402/403/404/422/429/5xx,
 * `GET /credits` + `GET /senders`. It was written WITHOUT network access:
 * **nothing here has been verified against the live API**. The send-body field
 * names are the single most likely drift point and live in
 * `buildMailketingV2SendBody` only. Stage 2 of the rollout (ADR-0151 §1)
 * exists to close that gap before any production flip.
 *
 * ## Semantics the rest of the module relies on
 *
 * - `success:true` on HTTP 200 means QUEUED BY THE PROVIDER — not delivered.
 *   The dispatcher stores it as `sent` (accepted); delivery is unknown.
 * - `success:false` on HTTP 200 is a refusal (non-retryable).
 * - `message_id` is provider-generated and is stored as `provider_message_id`
 *   after acceptance. It is NEVER an idempotency key and never sent by us.
 * - No error text from the provider body is ever copied into a result: bodies
 *   can echo the recipient, and a hostile or buggy intermediary could echo
 *   the token. Classification yields fixed strings plus, at most, a short
 *   allow-listed `code`.
 */

import { parseRetryAfterClamped } from "../../../lib/integration/retry-after";

export const MAILKETING_API_VERSIONS = ["v1", "v2"] as const;
export type MailketingApiVersion = (typeof MAILKETING_API_VERSIONS)[number];

/** Stage 0..2 default (ADR-0151 §1): v1 stays the default until the owner flips it. Never changes silently. */
export const DEFAULT_MAILKETING_API_VERSION: MailketingApiVersion = "v1";

/** The one production API host. A tenant, operator or request can never name another (SSRF-safe, ADR-0151 §6). */
export const MAILKETING_V2_ALLOWED_HOSTS = ["api.mailketing.co.id"] as const;
export const MAILKETING_V2_DEFAULT_BASE_URL = "https://api.mailketing.co.id";

export const MAILKETING_V2_MAX_RESPONSE_BYTES = 64 * 1024;
export const MAILKETING_V2_MIN_RETRY_AFTER_MS = 1_000;
export const MAILKETING_V2_MAX_RETRY_AFTER_MS = 60 * 60_000;
/**
 * Rollout stage-2 acknowledgement (ADR-0151 §1). Until an operator sets
 * `EMAIL_MAILKETING_V2_VERIFIED=true` after the live check (field names, auth
 * scheme, /credits shape), v2 works but is NOT approved for production and every
 * dispatch pass / `config:validate` says so.
 */
export function isMailketingV2Verified(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.EMAIL_MAILKETING_V2_VERIFIED?.trim() === "true";
}

export const MAILKETING_V2_UNVERIFIED_WARNING =
  "Mailketing v2 contract UNVERIFIED: production v2 is NOT approved until the live stage-2 check " +
  "(send-body field names, auth scheme, /credits shape) is done and EMAIL_MAILKETING_V2_VERIFIED=true is set (ADR-0151).";

/**
 * v1 deprecation notice (Issue #1159, ADR-0151 §1). OPT-IN: with
 * `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE=true`, a deployment that still sends
 * through Mailketing v1 gets a loud warning from `config:validate`,
 * `email:dispatch` and every dispatch pass. It changes NO behaviour: v1 stays the
 * default and nothing switches silently. Returns null when no notice applies
 * (flag off, another provider, or v2 already selected).
 */
export const MAILKETING_V1_DEPRECATION_WARNING =
  "Mailketing v1 is DEPRECATED: the vendor target is REST API v2 (ADR-0151). v1 remains only as a limited, " +
  "audited rollback window; plan the v2 migration (EMAIL_MAILKETING_API_VERSION=v2) and the v1 end-of-support removal.";

export function mailketingV1DeprecationNotice(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env.EMAIL_MAILKETING_V1_DEPRECATION_NOTICE?.trim() !== "true") {
    return null;
  }

  if (env.EMAIL_PROVIDER !== "mailketing") {
    return null;
  }

  const version = resolveMailketingApiVersion(env);

  return version.ok && version.version === "v1"
    ? MAILKETING_V1_DEPRECATION_WARNING
    : null;
}

/** How long a 402 (no credit) holds a message without spending a retry. */
export const MAILKETING_V2_CREDIT_HOLD_MS = 15 * 60_000;

export type MailketingApiVersionResolution =
  { ok: true; version: MailketingApiVersion } | { ok: false; reason: string };

/**
 * Fail-closed version switch. Unset or blank = the documented default (`v1`).
 * ANY other value that is not exactly `v1` or `v2` is a configuration error —
 * never silently coerced to v1 (a typo such as `V2`/`2` that quietly kept v1
 * would leave an operator believing the migration happened).
 */
export function resolveMailketingApiVersion(
  env: NodeJS.ProcessEnv = process.env
): MailketingApiVersionResolution {
  const raw = env.EMAIL_MAILKETING_API_VERSION;

  if (raw === undefined || raw.trim() === "") {
    return { ok: true, version: DEFAULT_MAILKETING_API_VERSION };
  }

  const value = raw.trim();

  if ((MAILKETING_API_VERSIONS as readonly string[]).includes(value)) {
    return { ok: true, version: value as MailketingApiVersion };
  }

  return {
    ok: false,
    reason: `EMAIL_MAILKETING_API_VERSION must be one of [${MAILKETING_API_VERSIONS.join(", ")}].`
  };
}

export type MailketingV2BaseUrlResolution =
  { ok: true; baseUrl: string } | { ok: false; reason: string };

/**
 * v2 base URL: unset = the fixed production host. A configured value is
 * accepted only if it is exactly the allow-listed origin — https, allow-listed
 * host, no credentials, no port, no path/query/fragment. It is not an
 * arbitrary endpoint (the v1 variable of the same name still is one; v1 is
 * unchanged by design).
 */
export function resolveMailketingV2BaseUrl(
  raw: string | undefined
): MailketingV2BaseUrlResolution {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, baseUrl: MAILKETING_V2_DEFAULT_BASE_URL };
  }

  let url: URL;

  try {
    url = new URL(raw.trim());
  } catch {
    return {
      ok: false,
      reason: "EMAIL_MAILKETING_API_BASE_URL is not a valid URL."
    };
  }

  const allowed =
    url.protocol === "https:" &&
    (MAILKETING_V2_ALLOWED_HOSTS as readonly string[]).includes(
      url.hostname.toLowerCase()
    ) &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    (url.pathname === "/" || url.pathname === "") &&
    url.search === "" &&
    url.hash === "";

  if (!allowed) {
    return {
      ok: false,
      reason:
        `EMAIL_MAILKETING_API_BASE_URL is not allowed for Mailketing v2; ` +
        `only https://${MAILKETING_V2_ALLOWED_HOSTS[0]} is accepted.`
    };
  }

  return { ok: true, baseUrl: MAILKETING_V2_DEFAULT_BASE_URL };
}

/**
 * The v2 send body. Field names mirror the documented v1 names with the
 * transport changed to JSON — UNVERIFIED against the live v2 API (see header).
 * The token is deliberately not a parameter: it can only travel in a header.
 */
export function buildMailketingV2SendBody(input: {
  recipient: string;
  fromEmail: string;
  fromName: string;
  subject: string;
  content: string;
}): string {
  return JSON.stringify({
    recipient: input.recipient,
    from_email: input.fromEmail,
    from_name: input.fromName,
    subject: input.subject,
    content: input.content
  });
}

/**
 * A token goes into an HTTP header, so it must be visible ASCII only: no
 * whitespace, CR/LF (header injection) or non-ASCII. Checked in the resolver
 * and `config:validate`; the reason names the variable, never the value.
 */
export function isMailketingTokenHeaderSafe(token: string): boolean {
  return /^[\x21-\x7E]{1,512}$/.test(token);
}

/**
 * Header-only credential scheme (Issue #1159, ADR-0151 Q12).
 *
 * The official docs name two header forms (`Authorization: Bearer <token>` and
 * `X-Api-Token: <token>`). Only `x-api-token` has live evidence: a downstream
 * deployment has sent production mail through v2 with it since 2026-11-12
 * (issue #1159 comment of 2026-11-14). `bearer` is kept as an explicit opt-in
 * and is NOT corroborated by any live consumer. Which one the vendor treats as
 * canonical remains an open decision until the stage-2 check.
 */
export const MAILKETING_V2_AUTH_SCHEMES = ["x-api-token", "bearer"] as const;
export type MailketingV2AuthScheme =
  (typeof MAILKETING_V2_AUTH_SCHEMES)[number];

/** Default = the scheme with live evidence. Changing it is a deliberate, documented act. */
export const DEFAULT_MAILKETING_V2_AUTH_SCHEME: MailketingV2AuthScheme =
  "x-api-token";

export type MailketingV2AuthSchemeResolution =
  { ok: true; scheme: MailketingV2AuthScheme } | { ok: false; reason: string };

/**
 * Fail-closed scheme switch (same discipline as the version switch). Unset or
 * blank = the default; exactly `x-api-token` or `bearer` otherwise. Any other
 * value (`Bearer`, `x_api_token`, a typo) is a configuration error, never
 * coerced: a silent fallback would send the token in a header the operator
 * did not choose. The reason never echoes the offending value.
 */
export function resolveMailketingV2AuthScheme(
  env: NodeJS.ProcessEnv = process.env
): MailketingV2AuthSchemeResolution {
  const raw = env.EMAIL_MAILKETING_V2_AUTH_SCHEME;

  if (raw === undefined || raw.trim() === "") {
    return { ok: true, scheme: DEFAULT_MAILKETING_V2_AUTH_SCHEME };
  }

  const value = raw.trim();

  if ((MAILKETING_V2_AUTH_SCHEMES as readonly string[]).includes(value)) {
    return { ok: true, scheme: value as MailketingV2AuthScheme };
  }

  return {
    ok: false,
    reason: `EMAIL_MAILKETING_V2_AUTH_SCHEME must be one of [${MAILKETING_V2_AUTH_SCHEMES.join(", ")}].`
  };
}

/** Header-only credential: exactly ONE credential header per request, never both. */
export function buildMailketingV2Headers(
  apiToken: string,
  hasBody: boolean,
  scheme: MailketingV2AuthScheme = DEFAULT_MAILKETING_V2_AUTH_SCHEME
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json"
  };

  if (scheme === "bearer") {
    headers.Authorization = `Bearer ${apiToken}`;
  } else {
    headers["X-Api-Token"] = apiToken;
  }

  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }

  return headers;
}

/** Seconds or an HTTP-date, clamped; `undefined` when absent or unusable. */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: Date
): number | undefined {
  return parseRetryAfterClamped(
    value,
    now,
    MAILKETING_V2_MIN_RETRY_AFTER_MS,
    MAILKETING_V2_MAX_RETRY_AFTER_MS
  );
}

// No `@`: an address-looking value must never be stored as a provider id.
const SAFE_ID = /^[A-Za-z0-9._:+=-]{1,128}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Read-only account probes (Issue #1160, ADR-0151 sections 2 and 6)
// ---------------------------------------------------------------------------
//
// `GET /api/v2/credits` and `GET /api/v2/senders` feed `email:senders:verify`.
// Their RESPONSE SHAPES are not verified against the live API either (the same
// stage-2 caveat as the send body). The parsers are therefore FAIL-CLOSED: a
// balance is read only from an explicit non-negative number, and a sender
// counts as verified only when an entry names its address AND says so
// explicitly (`verified: true` or `status: "verified"`). Anything else (an
// unknown shape, a missing flag, a different word) is "not verified" / "unknown",
// which HOLDS mail rather than sending it from an address nobody confirmed.

/** At most this many sender entries are read from one response (bounded work on hostile input). */
export const MAILKETING_V2_MAX_SENDER_ENTRIES = 1000;

const SENDER_ADDRESS = /^[^@\s]{1,128}@[^@\s]{1,253}$/;

export type MailketingV2CreditsParse =
  { ok: true; balance: number } | { ok: false };

/** `{ success: true, data: { credits | credit | balance: <number> } }`; anything else is unknown. */
export function parseMailketingV2Credits(
  rawBody: string
): MailketingV2CreditsParse {
  const body = parseJson(rawBody);

  if (!body || body.success !== true || !isRecord(body.data)) {
    return { ok: false };
  }

  for (const key of ["credits", "credit", "balance"]) {
    const value = body.data[key];

    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return { ok: true, balance: Math.floor(value) };
    }
  }

  return { ok: false };
}

export type MailketingV2SendersParse =
  | {
      ok: true;
      /** Lower-cased addresses the provider explicitly reports as verified. */
      verified: ReadonlySet<string>;
      /** Addresses whose entries contradict each other (flags or duplicates): unknown, never verified. */
      ambiguous: ReadonlySet<string>;
    }
  | { ok: false };

/** `{ success: true, data: [ { email | from_email | sender, verified | status } ] }` (or `data.senders`). */
export function parseMailketingV2Senders(
  rawBody: string
): MailketingV2SendersParse {
  const body = parseJson(rawBody);

  if (!body || body.success !== true) return { ok: false };

  const list = Array.isArray(body.data)
    ? body.data
    : isRecord(body.data) && Array.isArray(body.data.senders)
      ? body.data.senders
      : null;

  if (!list) return { ok: false };

  // Issue #1160 audit L5: one verdict per address. An entry whose two flags
  // disagree (`verified: true` with a non-"verified" status, or the reverse),
  // or an address listed twice with different verdicts, is AMBIGUOUS: neither
  // verified nor unverified, recorded as unknown (a hold), never as verified.
  const verdicts = new Map<string, "verified" | "unverified" | "ambiguous">();

  for (const entry of list.slice(0, MAILKETING_V2_MAX_SENDER_ENTRIES)) {
    if (!isRecord(entry)) continue;

    const rawAddress = [entry.email, entry.from_email, entry.sender].find(
      (candidate): candidate is string => typeof candidate === "string"
    );

    if (!rawAddress) continue;

    const address = rawAddress.trim().toLowerCase();

    if (!SENDER_ADDRESS.test(address)) continue;

    const flagSays =
      entry.verified === undefined ? null : entry.verified === true;
    const statusSays =
      entry.status === undefined ? null : entry.status === "verified";
    let verdict: "verified" | "unverified" | "ambiguous";

    if (flagSays !== null && statusSays !== null && flagSays !== statusSays) {
      verdict = "ambiguous";
    } else {
      verdict =
        flagSays === true || statusSays === true ? "verified" : "unverified";
    }

    const previous = verdicts.get(address);

    verdicts.set(
      address,
      previous === undefined || previous === verdict ? verdict : "ambiguous"
    );
  }

  const verified = new Set<string>();
  const ambiguous = new Set<string>();

  for (const [address, verdict] of verdicts) {
    if (verdict === "verified") verified.add(address);
    if (verdict === "ambiguous") ambiguous.add(address);
  }

  return { ok: true, verified, ambiguous };
}

export type MailketingV2HttpCategory =
  | "auth" // 401
  | "credit" // 402
  | "sender" // 403
  | "invalid" // 400/404/422 and other 4xx
  | "rate_limited" // 429
  | "server" // 5xx
  | "redirect"; // 3xx (never followed: the token must not follow a Location)

export type MailketingV2Outcome =
  | { kind: "accepted"; messageId?: string }
  | { kind: "refused"; code?: string }
  | { kind: "malformed" }
  | {
      kind: "http";
      status: number;
      category: MailketingV2HttpCategory;
      retryAfterMs?: number;
    };

/** Pure classifier of one completed v2 HTTP exchange (used for send AND health). */
export function classifyMailketingV2Response(
  status: number,
  rawBody: string,
  retryAfterHeader: string | null,
  now: Date
): MailketingV2Outcome {
  if (status >= 200 && status < 300) {
    const body = parseJson(rawBody);

    if (body === null || typeof body.success !== "boolean") {
      return { kind: "malformed" };
    }

    if (body.success === false) {
      const error = isRecord(body.error) ? body.error : body;
      const code =
        typeof error.code === "string" && SAFE_CODE.test(error.code)
          ? error.code
          : undefined;

      return { kind: "refused", code };
    }

    const data = isRecord(body.data) ? body.data : {};
    const messageId =
      typeof data.message_id === "string" && SAFE_ID.test(data.message_id)
        ? data.message_id
        : undefined;

    return { kind: "accepted", messageId };
  }

  const category: MailketingV2HttpCategory =
    status === 401
      ? "auth"
      : status === 402
        ? "credit"
        : status === 403
          ? "sender"
          : status === 429
            ? "rate_limited"
            : status >= 500
              ? "server"
              : status >= 300 && status < 400
                ? "redirect"
                : "invalid";

  return {
    kind: "http",
    status,
    category,
    retryAfterMs:
      category === "rate_limited"
        ? parseRetryAfterMs(retryAfterHeader, now)
        : undefined
  };
}
