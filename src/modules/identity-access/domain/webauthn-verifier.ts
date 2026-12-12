/**
 * Passkey (WebAuthn) ceremony verification — the core of ADR-0168, slice S1.
 * No database, no network, no clock, no configuration read: the caller supplies
 * what was expected (challenge digest, origins, RP ID, the stored credential)
 * and gets back either the facts to persist or a coarse rejection reason. The
 * one side effect is observability (#1608): `run()` increments
 * `webauthn_verification_total` once per call and logs an `internal` outcome
 * through the process-wide logger; both are no-ops until a sink or metrics
 * adapter is mounted, and neither carries a credential, challenge or origin.
 *
 * The checks are ADR-0168 amendment A6, items 1-10, and every one of them has a
 * test that fails when the check is removed (`tests/webauthn-verifier.test.ts`,
 * the red matrix). What is deliberately NOT here, because it needs state:
 *
 * - consuming the challenge (digest AND purpose AND tenant AND principal or
 *   session in one atomic `UPDATE ... WHERE`) — the caller does that with
 *   {@link VerifiedAssertion.challengeDigest};
 * - the compare-and-set counter update (A7) — {@link evaluateSignCount} only
 *   decides; the caller's `UPDATE ... WHERE sign_count < $n` makes it atomic;
 * - global credential-id uniqueness and its uniform duplicate error (A6.6);
 * - the uniform error and equal work towards the client (A9) — reasons here
 *   are for internal logs and audit only and must never reach a response.
 *
 * Attestation: any `fmt` is accepted and `attStmt` is never verified or
 * trusted (A6); `fmt` is returned for telemetry only.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { log } from "../../../lib/logging/logger";
import { sanitizeErrorForLog } from "../../../lib/logging/error-sanitizer";
import { recordCounter } from "../../../lib/observability/metrics-port";
import { isWellFormedRpId } from "./passkey-rp-config";
import {
  decodeCbor,
  decodeCborItem,
  CborError,
  type CborMap
} from "./webauthn-cbor";
import {
  parseCoseKey,
  supportedCoseAlgorithms,
  verifyCoseSignature,
  CoseError,
  type CoseAlgorithm
} from "./webauthn-cose";

export type WebAuthnRejectReason =
  | "malformed" // shape, encoding, size, CBOR or authenticator-data structure
  | "client_data" // clientDataJSON type, crossOrigin, topOrigin
  | "challenge"
  | "origin"
  | "rp_id"
  | "flags" // UP, UV, BE/BS, AT on assertion
  | "credential" // id/rawId/authData mismatch, not allowed, userHandle
  | "algorithm" // unsupported alg, kty/crv mismatch, unusable key
  | "signature"
  | "counter_quarantine" // counter did not advance, BE=0: quarantine (A7)
  | "counter_synced" // counter did not advance, BE=1: reject + audit high
  // An exception that is NOT a consequence of the input: a defect in our own
  // code or a misconfigured caller. Never "hostile input": it is counted and
  // logged apart from `malformed` (#1608, ADR-0168 S3 prerequisite).
  | "internal";

export type WebAuthnResult<T> =
  { ok: true; value: T } | { ok: false; reason: WebAuthnRejectReason };

export interface RegistrationExpectation {
  /** SHA-256 of the raw challenge bytes issued for this ceremony. */
  challengeDigest: Uint8Array;
  /** Exact-string origin allow-list (A6.3). */
  origins: readonly string[];
  /** The RP ID the options were issued for; stored per credential. */
  rpId: string;
  /** Policy subset of {@link supportedCoseAlgorithms}; defaults to all of it. */
  algorithms?: readonly CoseAlgorithm[];
}

export interface RegisteredCredential {
  credentialId: Uint8Array;
  /** The COSE_Key exactly as the authenticator sent it. */
  publicKeyCose: Uint8Array;
  alg: CoseAlgorithm;
  signCount: number;
  backupEligible: boolean;
  backupState: boolean;
  aaguid: Uint8Array;
  rpId: string;
  /** Telemetry only — never trusted (A6). */
  fmt: string;
  challengeDigest: Uint8Array;
}

/**
 * What an assertion must match. The verifier supports the NON-DISCOVERABLE flow
 * only: the principal is known before the ceremony, `allowCredentialIds` is the
 * non-empty list the options carried, and a returned `userHandle` is OPTIONAL
 * (absent, `null` and `""` mean none). A future discoverable (usernameless)
 * mode has no `allowCredentials` to anchor on, so it MUST require `userHandle`
 * and resolve the principal from it; it must not be added by relaxing this
 * contract, and an empty `allowCredentialIds` never verifies.
 */
export interface AssertionExpectation {
  challengeDigest: Uint8Array;
  origins: readonly string[];
  /** The non-empty allowCredentials list the options carried (A6.9). */
  allowCredentialIds: readonly Uint8Array[];
  /** The principal's WebAuthn user handle (1-64 bytes); a returned userHandle must equal it. */
  userHandle: Uint8Array;
}

export interface StoredCredential {
  credentialId: Uint8Array;
  publicKeyCose: Uint8Array;
  alg: CoseAlgorithm;
  signCount: number;
  backupEligible: boolean;
  rpId: string;
}

export interface VerifiedAssertion {
  credentialId: Uint8Array;
  newSignCount: number;
  backupState: boolean;
  challengeDigest: Uint8Array;
}

export interface AuthenticatorData {
  rpIdHash: Uint8Array;
  up: boolean;
  uv: boolean;
  be: boolean;
  bs: boolean;
  signCount: number;
  attested?: {
    aaguid: Uint8Array;
    credentialId: Uint8Array;
    publicKeyCose: Uint8Array;
    coseMap: CborMap;
  };
}

export const MAX_CREDENTIAL_ID_BYTES = 1023;
const MAX_ENCODED_BYTES = 16 * 1024;
const MAX_SIGNATURE_BYTES = 1024;
const MAX_USER_HANDLE_BYTES = 64;

class Reject extends Error {
  constructor(readonly reason: WebAuthnRejectReason) {
    super(reason);
  }
}

function reject(reason: WebAuthnRejectReason): never {
  throw new Reject(reason);
}

/** Which ceremony a verification belongs to; the `operation` label of the metric. */
export type WebAuthnOperation = "registration" | "assertion";

/**
 * Runs one verification and turns every outcome into a result. Genuine
 * input problems are `Reject`, `CoseError` and `CborError`; everything the
 * input can provoke from the platform (invalid UTF-8, invalid JSON) is
 * converted to `Reject("malformed")` where it happens (`parseClientDataJSON`),
 * so what reaches the last branch is NOT input: a programmer bug or a caller
 * that passed a structurally wrong expectation. That is `internal`, it is
 * logged with the sanitised error, and it is counted separately.
 *
 * Every outcome increments `webauthn_verification_total` once. The reason
 * class is for operators only and must never reach a response (A9).
 */
function run<T>(
  operation: WebAuthnOperation,
  body: () => T
): WebAuthnResult<T> {
  let result: WebAuthnResult<T>;
  try {
    result = { ok: true, value: body() };
  } catch (error) {
    if (error instanceof Reject) result = { ok: false, reason: error.reason };
    else if (error instanceof CoseError)
      result = { ok: false, reason: "algorithm" };
    else if (error instanceof CborError)
      result = { ok: false, reason: "malformed" };
    else {
      result = { ok: false, reason: "internal" };
      log("error", "webauthn.verifier.internal_error", {
        operation,
        error: sanitizeErrorForLog(error)
      });
    }
  }
  recordCounter("webauthn_verification_total", {
    operation,
    outcome: result.ok ? "ok" : result.reason
  });
  return result;
}

const sha256 = (data: Uint8Array) =>
  new Uint8Array(createHash("sha256").update(data).digest());

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Strict base64url: URL alphabet, no padding, and canonical (the unused low
 * bits of the last character are zero), so exactly one string maps to each
 * byte sequence.
 */
export function decodeBase64UrlStrict(
  value: unknown,
  maxBytes: number
): Uint8Array {
  if (typeof value !== "string" || value.length === 0) reject("malformed");
  if (value.length > Math.ceil((maxBytes * 4) / 3)) reject("malformed");
  // Re-encoding must give the input back: that one comparison refuses padding,
  // the standard alphabet, whitespace, stray characters and non-zero spare bits.
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) reject("malformed");
  return new Uint8Array(decoded);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A6.1: strict UTF-8, no BOM, one JSON object. The BOM is refused explicitly
 * rather than left to `JSON.parse` (which also refuses U+FEFF today): the rule
 * must not depend on a parser detail.
 */
export function parseClientDataJSON(raw: Uint8Array): Record<string, unknown> {
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)
    reject("malformed");
  // Invalid UTF-8 (TypeError), invalid JSON (SyntaxError) and a parser that
  // gives up on hostile nesting (RangeError) are all consequences of the
  // INPUT, so they are refused here as `malformed` and never reach run()'s
  // "unforeseen exception" branch (#1608).
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(raw));
  } catch {
    reject("malformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    reject("malformed");
  return parsed as Record<string, unknown>;
}

/** A6.1-A6.3. Returns the challenge digest after matching it. */
function checkClientData(
  raw: Uint8Array,
  type: "webauthn.create" | "webauthn.get",
  expected: { challengeDigest: Uint8Array; origins: readonly string[] }
): Uint8Array {
  const data = parseClientDataJSON(raw);
  if (data.type !== type) reject("client_data");
  const challengeDigest = sha256(decodeBase64UrlStrict(data.challenge, 1024));
  if (!equalBytes(challengeDigest, expected.challengeDigest))
    reject("challenge");
  if (!expected.origins.includes(data.origin as string)) reject("origin");
  if (Object.hasOwn(data, "crossOrigin") && data.crossOrigin !== false)
    reject("client_data");
  if (Object.hasOwn(data, "topOrigin")) reject("client_data");
  return challengeDigest;
}

/**
 * A6.4. Flags AT and ED alone decide what follows the 37-byte header; the COSE
 * key and the extensions map are each exactly one CBOR item, and any byte left
 * over is refused.
 */
export function parseAuthenticatorData(buf: Uint8Array): AuthenticatorData {
  if (!(buf instanceof Uint8Array) || buf.length < 37) reject("malformed");
  const flags = buf[32] as number;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: AuthenticatorData = {
    rpIdHash: buf.slice(0, 32),
    up: (flags & 0x01) !== 0,
    uv: (flags & 0x04) !== 0,
    be: (flags & 0x08) !== 0,
    bs: (flags & 0x10) !== 0,
    signCount: view.getUint32(33)
  };
  let pos = 37;
  if (flags & 0x40) {
    if (buf.length < pos + 18) reject("malformed");
    const aaguid = buf.slice(pos, pos + 16);
    const idLength = view.getUint16(pos + 16);
    pos += 18;
    if (idLength === 0 || idLength > MAX_CREDENTIAL_ID_BYTES)
      reject("malformed");
    if (buf.length < pos + idLength) reject("malformed");
    const credentialId = buf.slice(pos, pos + idLength);
    pos += idLength;
    const cose = decodeCborItem(buf, pos);
    if (!(cose.value instanceof Map)) reject("malformed");
    out.attested = {
      aaguid,
      credentialId,
      publicKeyCose: buf.slice(pos, cose.end),
      coseMap: cose.value
    };
    pos = cose.end;
  }
  if (flags & 0x80) {
    const extensions = decodeCborItem(buf, pos);
    if (!(extensions.value instanceof Map)) reject("malformed");
    pos = extensions.end;
  }
  if (pos !== buf.length) reject("malformed");
  return out;
}

/** A6.4 (UP, UV) and A6.5 (BE=0 ⇒ BS=0). */
function checkFlags(authData: AuthenticatorData): void {
  if (!authData.up || !authData.uv) reject("flags");
  if (!authData.be && authData.bs) reject("flags");
}

function readObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    reject("malformed");
  return value as Record<string, unknown>;
}

/** A6.6: `id` and `rawId` are the same strict base64url string. */
function readCredentialId(input: Record<string, unknown>): Uint8Array {
  if (input.type !== "public-key") reject("malformed");
  if (input.id !== input.rawId) reject("credential");
  return decodeBase64UrlStrict(input.rawId, MAX_CREDENTIAL_ID_BYTES);
}

function checkExpectation(
  expected: {
    challengeDigest: Uint8Array;
    origins: readonly string[];
    userHandle?: Uint8Array;
  },
  rpId: string,
  needsUserHandle: boolean
): void {
  // A misconfigured caller fails closed instead of matching nothing loosely.
  // This is the CALLER's defect (or corrupt server-side data), not the
  // client's input, so it is an unforeseen exception (`internal`: logged and
  // counted apart from `malformed`).
  const misconfigured =
    !(expected.challengeDigest instanceof Uint8Array) ||
    expected.challengeDigest.length !== 32 ||
    !Array.isArray(expected.origins) ||
    expected.origins.length === 0 ||
    !expected.origins.every((o) => typeof o === "string" && o !== "") ||
    !isWellFormedRpId(rpId) ||
    (needsUserHandle &&
      (!(expected.userHandle instanceof Uint8Array) ||
        expected.userHandle.length < 1 ||
        expected.userHandle.length > MAX_USER_HANDLE_BYTES));

  if (misconfigured) throw new Error("webauthn expectation is misconfigured");
}

/**
 * Verifies a registration (`navigator.credentials.create`) response in its
 * JSON serialization (`PublicKeyCredential.toJSON()`, base64url fields).
 */
export function verifyRegistration(
  input: unknown,
  expected: RegistrationExpectation
): WebAuthnResult<RegisteredCredential> {
  return run("registration", () => {
    checkExpectation(expected, expected.rpId, false);
    const credential = readObject(input);
    const response = readObject(credential.response);
    const rawId = readCredentialId(credential);
    const clientDataJSON = decodeBase64UrlStrict(
      response.clientDataJSON,
      MAX_ENCODED_BYTES
    );
    const challengeDigest = checkClientData(
      clientDataJSON,
      "webauthn.create",
      expected
    );
    const attestation = decodeCbor(
      decodeBase64UrlStrict(response.attestationObject, MAX_ENCODED_BYTES)
    );
    if (!(attestation instanceof Map) || attestation.size !== 3)
      reject("malformed");
    const fmt = attestation.get("fmt");
    const authDataBytes = attestation.get("authData");
    // attStmt must be present and a map, and is then ignored entirely.
    if (typeof fmt !== "string" || !(attestation.get("attStmt") instanceof Map))
      reject("malformed");
    const authData = parseAuthenticatorData(authDataBytes as Uint8Array);
    if (!authData.attested) reject("malformed");
    if (
      !equalBytes(
        authData.rpIdHash,
        sha256(new TextEncoder().encode(expected.rpId))
      )
    )
      reject("rp_id");
    checkFlags(authData);
    if (!equalBytes(authData.attested.credentialId, rawId))
      reject("credential");
    const publicKey = parseCoseKey(authData.attested.coseMap);
    const allowed = expected.algorithms ?? supportedCoseAlgorithms();
    if (
      !allowed.includes(publicKey.alg) ||
      !supportedCoseAlgorithms().includes(publicKey.alg)
    )
      reject("algorithm");
    return {
      credentialId: rawId,
      publicKeyCose: authData.attested.publicKeyCose,
      alg: publicKey.alg,
      signCount: authData.signCount,
      backupEligible: authData.be,
      backupState: authData.bs,
      aaguid: authData.attested.aaguid,
      rpId: expected.rpId,
      fmt,
      challengeDigest
    };
  });
}

function parseStoredKey(stored: StoredCredential) {
  let publicKey;
  try {
    publicKey = parseCoseKey(stored.publicKeyCose);
  } catch (error) {
    throw new Error("the stored credential key is unusable", {
      cause: error
    });
  }
  if (
    publicKey.alg !== stored.alg ||
    !supportedCoseAlgorithms().includes(publicKey.alg)
  )
    throw new Error("the stored credential algorithm is unusable");
  return publicKey;
}

/**
 * Verifies an authentication (`navigator.credentials.get`) response against
 * the credential the caller looked up by `rawId`. The algorithm always comes
 * from the stored credential, never from the response (A6.7).
 */
export function verifyAssertion(
  input: unknown,
  expected: AssertionExpectation,
  stored: StoredCredential
): WebAuthnResult<VerifiedAssertion> {
  return run("assertion", () => {
    checkExpectation(expected, stored.rpId, true);
    const credential = readObject(input);
    const response = readObject(credential.response);
    const rawId = readCredentialId(credential);
    if (!equalBytes(rawId, stored.credentialId)) reject("credential");
    if (!expected.allowCredentialIds.some((id) => equalBytes(id, rawId)))
      reject("credential");
    const clientDataJSON = decodeBase64UrlStrict(
      response.clientDataJSON,
      MAX_ENCODED_BYTES
    );
    const challengeDigest = checkClientData(
      clientDataJSON,
      "webauthn.get",
      expected
    );
    const authDataBytes = decodeBase64UrlStrict(
      response.authenticatorData,
      MAX_ENCODED_BYTES
    );
    const authData = parseAuthenticatorData(authDataBytes);
    if (authData.attested) reject("flags");
    if (
      !equalBytes(
        authData.rpIdHash,
        sha256(new TextEncoder().encode(stored.rpId))
      )
    )
      reject("rp_id");
    checkFlags(authData);
    if (authData.be !== stored.backupEligible) reject("flags");
    // "No user handle" is absent, null, or the empty string: an authenticator
    // (or a client library) that has none to return may serialise it as "".
    // WebAuthn gives the empty value no meaning of its own, so it is treated
    // as absent; anything else must be strict base64url and equal ours (#1608).
    if (
      response.userHandle !== undefined &&
      response.userHandle !== null &&
      response.userHandle !== ""
    ) {
      const handle = decodeBase64UrlStrict(
        response.userHandle,
        MAX_USER_HANDLE_BYTES
      );
      if (!equalBytes(handle, expected.userHandle)) reject("credential");
    }
    // The key and algorithm come from OUR database, not from the client, so a
    // key that does not parse, an algorithm that disagrees with the one stored
    // beside it, or one this runtime cannot verify is a server-side defect:
    // `internal` (logged, counted), never a hostile-input class (#1608).
    const publicKey = parseStoredKey(stored);
    const signature = decodeBase64UrlStrict(
      response.signature,
      MAX_SIGNATURE_BYTES
    );
    const signed = new Uint8Array(authDataBytes.length + 32);
    signed.set(authDataBytes);
    signed.set(sha256(clientDataJSON), authDataBytes.length);
    if (!verifyCoseSignature(publicKey, signed, signature)) reject("signature");
    // Only now, after the signature, may the counter decide anything: a forged
    // response must never be able to quarantine someone's credential.
    const counter = evaluateSignCount(
      stored.signCount,
      authData.signCount,
      stored.backupEligible
    );
    if (!counter.ok) reject(counter.reason);
    return {
      credentialId: rawId,
      newSignCount: authData.signCount,
      backupState: authData.bs,
      challengeDigest
    };
  });
}

/**
 * The sign-counter rule (ADR-0168 §5.4 as amended by A7). Both zero: accept
 * (many synced passkeys never count). Otherwise the presented counter must be
 * strictly greater. A counter that does not advance quarantines a device-bound
 * credential (BE=0) and is a plain rejection, audited `high`, for a synced one
 * (BE=1).
 */
export function evaluateSignCount(
  stored: number,
  presented: number,
  backupEligible: boolean
):
  | { ok: true }
  | { ok: false; reason: "counter_quarantine" | "counter_synced" } {
  if (stored === 0 && presented === 0) return { ok: true };
  if (presented > stored) return { ok: true };
  return {
    ok: false,
    reason: backupEligible ? "counter_synced" : "counter_quarantine"
  };
}
