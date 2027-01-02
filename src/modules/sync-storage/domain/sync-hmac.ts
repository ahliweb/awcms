import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Versioned sync HMAC signatures (security advisory GHSA-c972-3q5p-g3h4).
 *
 * v1 (legacy): `HMAC(secret, "<timestamp>.<body>")`. Neither the tenant nor the
 * node is part of the signed material, so with one deployment-wide secret a
 * signature is not tied to a tenant. Refused unless the operator sets
 * `SYNC_HMAC_ALLOW_LEGACY=true` while moving older nodes to v2.
 *
 * v2 (canonical): binds tenant + node into the signed material with an explicit
 * version tag:
 *
 *   HMAC(secret, "v2:<tenantId>:<nodeCode>:<timestamp>:<body>")
 *
 * A v2 signature minted for tenant A no longer verifies when the request's
 * `X-AWCMS-Tenant-ID` header is swapped to tenant B, because the tenant id is
 * inside the signed material (different material → different HMAC). v2 is the
 * canonical scheme mirrored across awcms, awcms-mini, and the `awcms-sync-hmac`
 * skill; nodes MUST send `X-AWCMS-Signature-Version: 2`.
 *
 * Field constraints that keep the v2 material unambiguous: `tenantId` is a
 * UUID (enforced below) and `nodeCode` / `timestamp` come from HTTP headers,
 * which cannot contain the `:` delimiter's problematic neighbours (raw CR/LF) —
 * and `body` is the trailing field, so any `:` it contains cannot shift an
 * earlier field boundary.
 *
 * L1 delimiter hardening (audit PR #161, GHSA-c972-3q5p-g3h4): the schema
 * (`sql/010`, `node_code text`) puts no format constraint on `nodeCode`, so
 * `nodeCode` MAY contain `:`. Without a constrained `tenantId` that makes the
 * tenant/node boundary in `v2:<tenantId>:<nodeCode>:...` ambiguous —
 * `(tenantId="A", nodeCode="x:y")` and `(tenantId="A:x", nodeCode="y")` both
 * render `v2:A:x:y:...`, so their signatures are byte-identical and mutually
 * accepted. The auditor confirmed this is NOT cross-tenant exploitable (a
 * request's `tenantId` must be a valid UUID — no `:` — to reach any tenant data
 * via `withTenant`), but it is a latent ambiguity in security-signature code.
 *
 * Fix = Option A (zero regression): require `tenantId` to be a UUID at the v2
 * compute/verify boundary, BEFORE the material is built. A UUID is a fixed 36
 * chars and contains no `:`, so the tenant field boundary becomes unambiguous
 * and no two distinct (tenantId, nodeCode) pairs can collide on the tenant/node
 * split. This constrains ONLY `tenantId` — `nodeCode` is untouched, so every
 * already-deployed v1/v2 node (whose tenant id is a UUID) is unaffected. v1
 * material has no tenant field and is therefore not touched by this change.
 */

export const SYNC_SIGNATURE_VERSION_HEADER = "X-AWCMS-Signature-Version";
export const SYNC_SIGNATURE_VERSION_V2 = "2";

/**
 * Canonical tenant-id shape accepted in v2 material. Mirrors `UUID_PATTERN` in
 * `src/lib/database/tenant-context.ts` — the exact shape `withTenant` requires
 * before any tenant-scoped SQL runs. Kept as a local copy on purpose so this
 * domain module stays free of database/runtime imports (it only needs
 * `node:crypto`).
 */
const TENANT_ID_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isTenantIdUuid(tenantId: string): boolean {
  return TENANT_ID_UUID_PATTERN.test(tenantId);
}

/** v1 legacy material — tenant/node NOT bound (see file header). */
export function computeSyncSignature(
  secret: string,
  timestamp: string,
  body: string
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
}

/** v2 canonical material — binds tenant + node into the signature. */
export function computeSyncSignatureV2(
  secret: string,
  tenantId: string,
  nodeCode: string,
  timestamp: string,
  body: string
): string {
  // A non-UUID tenantId is the only input that makes the v2 material
  // delimiter-ambiguous (see file header). Fail loudly rather than sign
  // ambiguous material — every legitimate caller already holds a UUID tenant
  // id, so this never fires on a real node.
  if (!isTenantIdUuid(tenantId)) {
    throw new Error(
      "computeSyncSignatureV2: tenantId must be a UUID (v2 material integrity)."
    );
  }

  return createHmac("sha256", secret)
    .update(`v2:${tenantId}:${nodeCode}:${timestamp}:${body}`)
    .digest("hex");
}

/** Timing-safe comparison of two hex-encoded digests. */
function timingSafeHexEqual(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected, "hex");
  const providedBuffer = Buffer.from(provided, "hex");

  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return timingSafeEqual(expectedBuffer, providedBuffer);
}

export function verifySyncSignature(
  secret: string,
  timestamp: string,
  body: string,
  providedSignature: string
): boolean {
  return timingSafeHexEqual(
    computeSyncSignature(secret, timestamp, body),
    providedSignature
  );
}

export function verifySyncSignatureV2(
  secret: string,
  tenantId: string,
  nodeCode: string,
  timestamp: string,
  body: string,
  providedSignature: string
): boolean {
  // Fail-closed on a non-UUID tenant id: it is the only input that makes the v2
  // material delimiter-ambiguous, and a real request's tenantId must be a UUID
  // to reach any tenant-scoped data (`withTenant`). Rejecting here — before the
  // material is built — means an ambiguous material is never even a candidate
  // match, and keeps `computeSyncSignatureV2`'s throw from escaping `verify`.
  if (!isTenantIdUuid(tenantId)) {
    return false;
  }

  return timingSafeHexEqual(
    computeSyncSignatureV2(secret, tenantId, nodeCode, timestamp, body),
    providedSignature
  );
}

export const DEFAULT_SYNC_MAX_SKEW_SECONDS = 300;
export const MAX_SYNC_MAX_SKEW_SECONDS = 600;

/**
 * The skew window from `AWCMS_SYNC_MAX_SKEW_SEC`. `config:validate` refuses a
 * bad value, but the server does not run it at boot, so the runtime bounds it
 * too: anything that is not a positive number means the default, and a larger
 * number means the cap.
 */
export function resolveSyncMaxSkewSeconds(raw: string | undefined): number {
  const seconds = Number(raw);

  return seconds > 0
    ? Math.min(seconds, MAX_SYNC_MAX_SKEW_SECONDS)
    : DEFAULT_SYNC_MAX_SKEW_SECONDS;
}

export function isTimestampWithinSkew(
  timestamp: string,
  now: Date,
  maxSkewSeconds: number
): boolean {
  const parsed = new Date(timestamp);

  if (Number.isNaN(parsed.getTime())) {
    return false;
  }

  const skewSeconds = Math.abs(now.getTime() - parsed.getTime()) / 1000;

  return skewSeconds <= maxSkewSeconds;
}

/**
 * v3 (ADR-0200 section 3): signed with the node's OWN key, and bound to method,
 * path, key id and nonce as well as tenant and node. Nine lines joined with a
 * line feed, no line feed at the end. No route accepts it yet.
 */
export const SYNC_SIGNATURE_VERSION_V3 = "3";
export const SYNC_KEY_ID_HEADER = "X-AWCMS-Key-ID";
export const SYNC_NONCE_HEADER = "X-AWCMS-Nonce";

const V3_FIRST_LINE = "AWCMS-SYNC-V3";
const V3_METHOD_PATTERN = /^[A-Z]{1,16}$/;
/** A route constant: no query, no fragment, printable ASCII only. */
const V3_PATH_PATTERN = /^\/[!-"$->@-~]*$/;
/** The 32 hex digits of the key id, as the key text carries them. */
const V3_KEY_ID_PATTERN = /^[0-9a-f]{32}$/;
const V3_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const V3_NONCE_PATTERN = /^[A-Za-z0-9_.:-]{16,128}$/;
/** Printable ASCII: the code travels in a header. */
const V3_NODE_CODE_PATTERN = /^[ -~]+$/;
/** The 32 random bytes of a key text, base64url without padding. */
const V3_KEY_RANDOM_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const V3_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

/** `awcmsn_<key id>_<random>`, with the key id of the signed lines. */
function isSyncNodeKeyText(key: string, keyId: string): boolean {
  const prefix = `awcmsn_${keyId}_`;

  return (
    key.startsWith(prefix) &&
    V3_KEY_RANDOM_PATTERN.test(key.slice(prefix.length))
  );
}

export type SyncSignatureV3Input = {
  method: string;
  path: string;
  tenantId: string;
  nodeCode: string;
  keyId: string;
  timestamp: string;
  nonce: string;
  /** The body bytes as received, before any decoding. A string is UTF-8. */
  body: string | Uint8Array;
};

/**
 * The signed text, or `null` when a field is not in its one accepted shape. A
 * line feed in any field would let the lines shift, so no shape allows one.
 */
export function buildSyncSignatureMaterialV3(
  input: SyncSignatureV3Input
): string | null {
  const { method, path, tenantId, nodeCode, keyId, timestamp, nonce } = input;

  if (
    !V3_METHOD_PATTERN.test(method) ||
    !V3_PATH_PATTERN.test(path) ||
    !isTenantIdUuid(tenantId) ||
    !V3_NODE_CODE_PATTERN.test(nodeCode) ||
    !V3_KEY_ID_PATTERN.test(keyId) ||
    !V3_TIMESTAMP_PATTERN.test(timestamp) ||
    !V3_NONCE_PATTERN.test(nonce)
  ) {
    return null;
  }

  return [
    V3_FIRST_LINE,
    method,
    path,
    tenantId,
    nodeCode,
    keyId,
    timestamp,
    nonce,
    createHash("sha256").update(input.body).digest("hex")
  ].join("\n");
}

/** `key` is the whole key text of the node (`awcmsn_<key id>_<random>`). */
export function computeSyncSignatureV3(
  key: string,
  input: SyncSignatureV3Input
): string {
  const material = buildSyncSignatureMaterialV3(input);

  if (material === null || !isSyncNodeKeyText(key, input.keyId)) {
    throw new Error(
      "computeSyncSignatureV3: a signed field or the key is malformed."
    );
  }

  return createHmac("sha256", key).update(material).digest("hex");
}

/** Fail-closed: a malformed field, key or signature, or a wrong one, is `false`. */
export function verifySyncSignatureV3(
  key: string,
  input: SyncSignatureV3Input,
  providedSignature: string
): boolean {
  if (
    buildSyncSignatureMaterialV3(input) === null ||
    !isSyncNodeKeyText(key, input.keyId) ||
    !V3_SIGNATURE_PATTERN.test(providedSignature)
  ) {
    return false;
  }

  return timingSafeHexEqual(
    computeSyncSignatureV3(key, input),
    providedSignature
  );
}

/**
 * The shared sync secret, or `undefined` when it is unset or only white space:
 * `config:validate` reads a blank value as unset, so the routes must too.
 */
export function resolveSyncSharedSecret(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const secret = env.AWCMS_SYNC_HMAC_SECRET;

  return secret?.trim() ? secret : undefined;
}
