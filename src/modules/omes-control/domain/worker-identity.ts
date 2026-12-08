/**
 * Asymmetric worker identity — canonical serialization, Ed25519 signature
 * verification, and envelope-freshness checks for the session-
 * UNauthenticated worker endpoints (ahliweb/omes#199, ADR-0122). This is the
 * highest-risk surface `omes_control` ships: every other endpoint in this
 * module runs behind `authorizeInTransaction` (a real tenant session); these
 * four (`/worker/enroll`, `/worker/poll`, `/worker/result`,
 * `/worker/heartbeat`) authenticate the caller by proof of possession of an
 * Ed25519 private key instead.
 *
 * ## Why headers, not body fields, carry the signature/nonce/timestamp
 *
 * The vendored OMES wire schemas (`contracts/v1/worker-*.schema.json`,
 * pinned by ahliweb/omes#197) all declare `additionalProperties: false`.
 * Adding a `signature` field to the body would violate the pinned contract
 * this module validates every envelope against
 * (`domain/contracts/validateOmesContract`) — the one thing #197's own
 * README calls out as non-negotiable. The transport-level identity proof
 * therefore travels as HTTP headers, which the pinned body schemas have no
 * opinion on. Which headers carry what depends on the worker's
 * `signature_scheme`, a column of its ENROLLMENT row (never a request value;
 * ADR-0177 option C, see "Signature schemes" below).
 *
 * ## Signature schemes (ADR-0177, option C)
 *
 * The verifier selects the scheme from the stored enrollment, so a request
 * cannot choose a weaker one (no downgrade):
 *
 *   - `omes-worker-legacy` — the eight-line form that shipped before ADR-0177
 *     (`buildCanonicalEnvelope`), signature in `X-Omes-Worker-Signature`. Kept
 *     so already-enrolled workers do not break. Timestamp/nonce SOURCE is per
 *     route and unchanged: `poll` body/body; `result` header/header;
 *     `heartbeat` body timestamp / header nonce; `ai-privacy-posture` and the
 *     two `hermes-orchestration-*` routes body timestamp / header nonce with
 *     the body nonce as a fallback.
 *   - `omes-worker-sig-v1` — the producer's `OMES-WORKER-SIG-V1` form
 *     (`buildCanonicalEnvelopeV1`), headers `X-OMES-Signature`,
 *     `X-OMES-Timestamp`, `X-OMES-Nonce`, `X-OMES-Worker-Id`. Timestamp and
 *     nonce are ALWAYS the headers (the body values are only cross-checked on
 *     `poll`, where the contract makes them equal). It does not sign
 *     tenant/server/worker, so the verifier compensates (see
 *     `application/worker-envelope-guard.ts`): `X-OMES-Worker-Id` must equal
 *     the body `worker_id`, the identifiers come ONLY from the body, and the
 *     drift test `tests/omes-control-worker-signature-schemes.test.ts` fails if a
 *     worker request schema stops requiring them.
 *   - `omes-worker-sig-v2` — the same framing plus explicit tenant, server and
 *     worker lines (`buildCanonicalEnvelopeV2`).
 *
 * For every scheme the signed body hash is over the RECEIVED BYTES (#1657
 * LOW-1) and the signature header must be canonical base64 of 64 bytes
 * (#1657 INFO-2).
 *
 * ## Producer status
 *
 * The OMES pull worker at its `main` now generates a real Ed25519 key and
 * signs with `OMES-WORKER-SIG-V1` (ahliweb/omes#362), which this module
 * verifies as `omes-worker-sig-v1`. The ENROLLMENT wire shape of that producer
 * (base64 raw key, `challenge_signature` in the body) still differs from the
 * vendored `worker-enrollment.request` this module validates, so
 * `DECLARED_WORKER_RANGE` is not raised by this change (module README, "Open
 * decisions").
 */
import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject
} from "node:crypto";

/** Bounded replay window for `X-Omes-Timestamp` (issue: "bounded window"). */
export const ENVELOPE_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

/**
 * The worker request-signature schemes (ADR-0177 option C). The value is the
 * `signature_scheme` column of the worker's enrollment row (`sql/500`) — never a
 * request header or body field.
 */
export const WORKER_SIGNATURE_SCHEMES = [
  "omes-worker-legacy",
  "omes-worker-sig-v1",
  "omes-worker-sig-v2"
] as const;

export type WorkerSignatureScheme = (typeof WORKER_SIGNATURE_SCHEMES)[number];

/** Scheme every enrollment that predates `sql/500` carries (the form in force before ADR-0177). */
export const LEGACY_WORKER_SIGNATURE_SCHEME: WorkerSignatureScheme =
  "omes-worker-legacy";

/**
 * The scheme a NEWLY issued enrollment challenge is pinned to unless an
 * authorised operator names another one (ADR-0177 option C, step 2, #1664).
 * `omes-worker-sig-v2` is the target scheme: version line plus the explicit
 * tenant/server/worker lines.
 *
 * Deliberately distinct from `LEGACY_WORKER_SIGNATURE_SCHEME`, which is what the
 * `sql/500` column default and every enrollment that predates it carry. The two
 * answer different questions ("what do old rows mean" vs "what do new rows
 * get"), and conflating them is how the default stayed `legacy` after the v2
 * verifier shipped. Changing the default never rewrites an existing row: the
 * scheme is immutable per enrollment (trigger in `sql/500`).
 */
export const DEFAULT_ENROLLMENT_SIGNATURE_SCHEME: WorkerSignatureScheme =
  "omes-worker-sig-v2";

export function isWorkerSignatureScheme(
  value: unknown
): value is WorkerSignatureScheme {
  return (
    typeof value === "string" &&
    (WORKER_SIGNATURE_SCHEMES as readonly string[]).includes(value)
  );
}

/** Version line (domain separation) of the producer's request-signature form. */
export const WORKER_SIG_V1_VERSION_LINE = "OMES-WORKER-SIG-V1";

/** Header names. HTTP header names are case-insensitive; these are the lowercase lookup keys. */
export const WORKER_HEADER = {
  legacySignature: "x-omes-worker-signature",
  signature: "x-omes-signature",
  workerId: "x-omes-worker-id",
  timestamp: "x-omes-timestamp",
  nonce: "x-omes-nonce"
} as const;

/** How long a consumed nonce is retained for replay detection. */
export const NONCE_RETENTION_MS = 15 * 60 * 1000;

/**
 * `"ai-privacy-posture"` added by Issue ahliweb/omes#232: the OMES pull
 * worker delivers an `ai-privacy-posture-view` projection over the SAME
 * Ed25519-envelope-authenticated worker transport as poll/result/heartbeat
 * (ADR-0027's pull-worker/outbox delivery), rather than a new,
 * separately-authenticated inbound listener.
 *
 * `"hermes-orchestration-tree"` / `"hermes-orchestration-event"` added by
 * Issue ahliweb/omes#246 (OMES issue #183, ADR-0028): the OMES pull worker
 * delivers `hermes-orchestration-tree`/`hermes-orchestration-event`
 * projections over the same transport.
 */
export type WorkerRoute =
  | "poll"
  | "result"
  | "heartbeat"
  | "ai-privacy-posture"
  | "hermes-orchestration-tree"
  | "hermes-orchestration-event";

export type CanonicalEnvelopeInput = {
  method: string;
  path: string;
  tenantId: string;
  serverId: string;
  workerId: string;
  timestamp: string;
  nonce: string;
  /**
   * The request body. Pass the RECEIVED BYTES; a string is accepted for
   * callers that only have text and is hashed as its UTF-8 encoding.
   */
  rawBody: string | Uint8Array;
};

function bodyHashHex(rawBody: string | Uint8Array): string {
  return createHash("sha256")
    .update(
      typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody
    )
    .digest("hex");
}

function assertNoLineBreak(name: string, value: string): void {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error(`${name} must not contain a line break`);
  }
}

/**
 * The exact string a `omes-worker-legacy` Ed25519 signature is computed over.
 * Binds method, path, tenant, server, worker, timestamp, nonce and a hash of
 * the raw body bytes — so a signature cannot be replayed against a different
 * path/tenant/server/worker/body even if the nonce were somehow reused, and a
 * cross-tenant or cross-server substitution changes the signed string.
 */
export function buildCanonicalEnvelope(input: CanonicalEnvelopeInput): string {
  return [
    input.method.toUpperCase(),
    input.path,
    input.tenantId,
    input.serverId,
    input.workerId,
    input.timestamp,
    input.nonce,
    bodyHashHex(input.rawBody)
  ].join("\n");
}

export type CanonicalEnvelopeV1Input = {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  rawBody: string | Uint8Array;
};

/**
 * `omes-worker-sig-v1`: the producer's `OMES-WORKER-SIG-V1` string, six lines
 * joined by `\n` with no trailing newline (ahliweb/omes
 * `lib/omes/py/jobs/worker_signing.py` `canonical_string`, contracts/README.md
 * "Request signature headers"):
 *
 *     OMES-WORKER-SIG-V1
 *     <METHOD upper case>
 *     <URL path only>
 *     <lowercase hex sha256 of the exact body bytes>
 *     <nonce>
 *     <timestamp>
 *
 * Like the producer's signer, refuses a line break in any component (a newline
 * would let one message be read as another).
 */
export function buildCanonicalEnvelopeV1(
  input: CanonicalEnvelopeV1Input
): string {
  assertNoLineBreak("method", input.method);
  assertNoLineBreak("path", input.path);
  assertNoLineBreak("nonce", input.nonce);
  assertNoLineBreak("timestamp", input.timestamp);

  return [
    WORKER_SIG_V1_VERSION_LINE,
    input.method.toUpperCase(),
    input.path,
    bodyHashHex(input.rawBody),
    input.nonce,
    input.timestamp
  ].join("\n");
}

export const WORKER_SIG_V2_VERSION_LINE = "OMES-WORKER-SIG-V2";

export type CanonicalEnvelopeV2Input = CanonicalEnvelopeV1Input & {
  tenantId: string;
  serverId: string;
  workerId: string;
};

/**
 * `omes-worker-sig-v2` (ADR-0177 option C): the producer's framing with ONE
 * version line (its own, so a v1 signature can never verify as v2 and vice
 * versa), then method, path, tenant, server, worker, body hash, nonce,
 * timestamp. Nine lines, `\n` separated, no trailing newline. This is the
 * consumer-defined target scheme: the explicit identifier lines make the
 * tenant/server/worker binding an invariant of the signed string instead of a
 * property of the body schema.
 */
export function buildCanonicalEnvelopeV2(
  input: CanonicalEnvelopeV2Input
): string {
  assertNoLineBreak("method", input.method);
  assertNoLineBreak("path", input.path);
  assertNoLineBreak("tenantId", input.tenantId);
  assertNoLineBreak("serverId", input.serverId);
  assertNoLineBreak("workerId", input.workerId);
  assertNoLineBreak("nonce", input.nonce);
  assertNoLineBreak("timestamp", input.timestamp);

  return [
    WORKER_SIG_V2_VERSION_LINE,
    input.method.toUpperCase(),
    input.path,
    input.tenantId,
    input.serverId,
    input.workerId,
    bodyHashHex(input.rawBody),
    input.nonce,
    input.timestamp
  ].join("\n");
}

/**
 * Strict UTF-8 decode of received bytes (#1657 LOW-1, the HMAC rule of #1143
 * L-5): invalid UTF-8 returns `null` (the caller answers its neutral
 * rejection), and a leading BOM is KEPT in the decoded text (`ignoreBOM`) so
 * the text can never differ from the bytes that were hashed. The hash itself is
 * over the bytes, never over this text.
 */
export function decodeStrictUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes
    );
  } catch {
    return null;
  }
}

/** Version line of the enrollment proof of possession (ADR-0177 follow-up 1, #1657 LOW-3). */
export const ENROLL_PROOF_VERSION_LINE = "OMES-WORKER-ENROLL-V1";

/**
 * The string a worker pinned to `omes-worker-sig-v1/v2` signs ONCE at
 * enrollment as its proof of possession (the producer's `OMES-WORKER-ENROLL-V1`,
 * ahliweb/omes `enrollment_proof_message`): version line, challenge, tenant,
 * server and public key, `\n` separated, no trailing newline. Binding the
 * context means a captured proof cannot be replayed for another tenant, server
 * or key, and the version line separates it from every request signature. A
 * line break in a component is refused (it would let one message be read as
 * another), which is also why `publicKey` here is the single-line base64 raw
 * key, never a PEM.
 */
export function buildEnrollmentProofMessage(input: {
  challenge: string;
  tenantId: string;
  serverId: string;
  publicKey: string;
}): string {
  assertNoLineBreak("challenge", input.challenge);
  assertNoLineBreak("tenantId", input.tenantId);
  assertNoLineBreak("serverId", input.serverId);
  assertNoLineBreak("publicKey", input.publicKey);

  return [
    ENROLL_PROOF_VERSION_LINE,
    input.challenge,
    input.tenantId,
    input.serverId,
    input.publicKey
  ].join("\n");
}

const RAW_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
/** DER SubjectPublicKeyInfo prefix of an Ed25519 key; the raw 32 bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Converts the producer's public-key encoding (standard padded base64 of the
 * raw 32-byte key) to the PEM SPKI the rest of this module stores and
 * verifies with, so at rest every key is a PEM regardless of scheme. Returns
 * `null` for anything that is not exactly that encoding of a 32-byte key.
 */
export function rawEd25519KeyToSpkiPem(base64Key: unknown): string | null {
  if (typeof base64Key !== "string" || !RAW_KEY_PATTERN.test(base64Key)) {
    return null;
  }

  const raw = Buffer.from(base64Key, "base64");

  if (raw.length !== 32 || raw.toString("base64") !== base64Key) {
    return null;
  }

  const der = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  const pem = `-----BEGIN PUBLIC KEY-----\n${der.toString("base64")}\n-----END PUBLIC KEY-----\n`;

  return validateEd25519PublicKeyPem(pem).valid ? pem : null;
}

export type PublicKeyValidation =
  { valid: true; keyObject: KeyObject } | { valid: false; reason: string };

/**
 * The ONLY accepted public-key shape: PEM-encoded SPKI Ed25519
 * (`-----BEGIN PUBLIC KEY-----`, as `crypto.generateKeyPairSync("ed25519")
 * .publicKey.export({ type: "spki", format: "pem" })` produces). Rejects
 * anything else outright — no fallback to a hash-derived "key" string like
 * the pre-#199 stub worker sends.
 */
export function validateEd25519PublicKeyPem(pem: string): PublicKeyValidation {
  if (
    typeof pem !== "string" ||
    !pem.includes("BEGIN PUBLIC KEY") ||
    pem.length > 1024
  ) {
    return {
      valid: false,
      reason: "public_key must be a PEM-encoded SPKI key"
    };
  }

  let keyObject: KeyObject;

  try {
    keyObject = createPublicKey({ key: pem, format: "pem", type: "spki" });
  } catch {
    return { valid: false, reason: "public_key is not a parseable SPKI PEM" };
  }

  if (keyObject.asymmetricKeyType !== "ed25519") {
    return { valid: false, reason: "public_key must be an Ed25519 key" };
  }

  return { valid: true, keyObject };
}

/**
 * Verifies `signatureBase64` over `data` using `publicKeyPem`. Returns
 * `false` for any malformed input (bad base64, wrong key shape, wrong
 * algorithm) rather than throwing — every caller treats `false` as "reject,
 * neutral response", so a parse failure and a genuine bad signature are
 * indistinguishable to the caller, which is the point (no oracle).
 *
 * `node:crypto`'s one-shot `verify(null, data, key, signature)` is the
 * documented Ed25519 form (algorithm must be `null`) and internally performs
 * the comparison at the OpenSSL/libsodium layer — inherently branch-free
 * over the signature bytes, unlike a manual byte-by-byte compare. No
 * additional `timingSafeEqual` wrapping is needed (or possible: `verify`
 * returns a plain boolean, not two buffers to compare) for the signature
 * check itself; `timingSafeEqual` is exported here and used instead for the
 * enrollment-challenge-hash comparison in
 * `application/worker-enrollment-exchange.ts`, where the comparison IS
 * against raw bytes this module already fetched.
 */
export function verifyEd25519Signature(
  publicKeyPem: string,
  data: string | Uint8Array,
  signatureBase64: string
): boolean {
  const keyCheck = validateEd25519PublicKeyPem(publicKeyPem);

  if (!keyCheck.valid) {
    return false;
  }

  const signature = decodeCanonicalSignature(signatureBase64);

  if (!signature) {
    return false;
  }

  try {
    return cryptoVerify(
      null,
      typeof data === "string" ? Buffer.from(data, "utf8") : data,
      keyCheck.keyObject,
      signature
    );
  } catch {
    return false;
  }
}

const CANONICAL_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

/**
 * #1657 INFO-2: a signature header must be CANONICAL standard base64 (padded,
 * no whitespace, no URL alphabet) of exactly 64 bytes — the shape of the
 * producer's `X-OMES-Signature`. `Buffer.from(x, "base64")` is lenient (skips
 * junk, accepts the URL alphabet, ignores non-zero trailing bits), so the
 * decode is verified by re-encoding.
 */
export function decodeCanonicalSignature(value: unknown): Buffer | null {
  if (typeof value !== "string" || !CANONICAL_SIGNATURE_PATTERN.test(value)) {
    return null;
  }

  const bytes = Buffer.from(value, "base64");

  if (bytes.length !== 64 || bytes.toString("base64") !== value) {
    return null;
  }

  return bytes;
}

export { timingSafeEqual };

export type EnvelopeFreshnessResult =
  | { fresh: true; timestampMs: number }
  | { fresh: false; reason: "malformed_timestamp" | "outside_window" };

/**
 * Accepted timestamp spellings (#1657 INFO-2). `Date.parse` alone also accepts
 * RFC 1123 (`Thu, 01 Dec 2026 ...`), numeric offsets (`+00:00`) and other
 * engine-specific forms, so the shape is checked first.
 *
 *   - `"strict-seconds"` — `YYYY-MM-DDTHH:MM:SSZ`, the producer's form; used by
 *     `omes-worker-sig-v1` and `omes-worker-sig-v2`.
 *   - `"iso-utc"` — the same, with optional fractional seconds
 *     (`YYYY-MM-DDTHH:MM:SS.fffZ`, what `Date#toISOString` emits); used by
 *     `omes-worker-legacy` only, so an already-enrolled worker that stamps
 *     milliseconds keeps verifying. RFC 1123 and offsets are refused there too.
 */
export type EnvelopeTimestampFormat = "strict-seconds" | "iso-utc";

const STRICT_SECONDS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ISO_UTC_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export function parseEnvelopeTimestamp(
  timestamp: unknown,
  format: EnvelopeTimestampFormat
): number | null {
  if (typeof timestamp !== "string") {
    return null;
  }

  const shape =
    format === "strict-seconds" ? STRICT_SECONDS_TIMESTAMP : ISO_UTC_TIMESTAMP;

  if (!shape.test(timestamp)) {
    return null;
  }

  const ms = Date.parse(timestamp);

  if (!Number.isFinite(ms)) {
    return null;
  }

  // `Date.parse` rolls `2026-02-31` over to March; require the calendar date
  // and clock time to survive a round trip.
  if (new Date(ms).toISOString().slice(0, 19) !== timestamp.slice(0, 19)) {
    return null;
  }

  return ms;
}

/**
 * Bounded-window timestamp check. Neither "too old" nor "too far in the
 * future" is trusted — a future timestamp would let a captured envelope be
 * replayed right up until it "expires", which defeats the point of a
 * window.
 */
export function checkEnvelopeFreshness(
  timestampIso: string,
  now: Date,
  windowMs: number = ENVELOPE_TIMESTAMP_WINDOW_MS,
  format: EnvelopeTimestampFormat = "iso-utc"
): EnvelopeFreshnessResult {
  const timestampMs = parseEnvelopeTimestamp(timestampIso, format);

  if (timestampMs === null) {
    return { fresh: false, reason: "malformed_timestamp" };
  }

  const deltaMs = Math.abs(now.getTime() - timestampMs);

  if (deltaMs > windowMs) {
    return { fresh: false, reason: "outside_window" };
  }

  return { fresh: true, timestampMs };
}

const NONCE_PATTERN = /^[A-Za-z0-9_.:-]{16,128}$/;

export function isWellFormedNonce(nonce: unknown): nonce is string {
  return typeof nonce === "string" && NONCE_PATTERN.test(nonce);
}
