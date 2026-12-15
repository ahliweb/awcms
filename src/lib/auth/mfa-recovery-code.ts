/**
 * MFA recovery codes (Issue #184, hardened by Issue #1960) — single-use backup
 * codes shown once (enrollment-verify and regenerate), stored hash-only (never
 * a reversible form, unlike the TOTP secret itself — a recovery code never
 * needs to be recovered/displayed again after its one-time reveal).
 *
 * A recovery code BYPASSES the second factor, so its strength is the whole
 * control:
 *
 * - **Entropy.** 80 bits: 10 random bytes rendered as 16 base32 characters
 *   (`XXXX-XXXX-XXXX-XXXX`). The first generation was 40 bits.
 * - **Keyed hash.** `HMAC-SHA256(pepper, purpose | principal id | code)`,
 *   with the pepper taken from a server-side key ring
 *   (`AUTH_MFA_RECOVERY_PEPPER_KEYS`, the `field-encryption` ring pattern). A
 *   copy of the database alone therefore cannot be used to test guesses
 *   offline: without the pepper there is nothing to compute a candidate hash
 *   with. The principal id is part of the HMAC input, so the same code held by
 *   two people hashes differently.
 * - **Staged migration.** Codes issued before #1960 are 8 characters and stored
 *   as `sha256:<hex>`. They stay recognised, single-use, until the person
 *   regenerates (which deletes the whole old set). The two formats never
 *   overlap: only an 8-character code is tried against the legacy hash, and
 *   only a 16-character code against the keyed hash.
 *
 * Named `*RecoveryCode`, not `*Password...` — avoids the CodeQL
 * `js/insufficient-password-hash` false positive: a fast keyed hash is correct
 * for a CSPRNG-derived code, not a user-chosen password.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  keyedHash,
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRing
} from "../security/field-encryption";
import { resolveMfaEncryptionKey } from "./mfa-secret-crypto";
import { base32Encode } from "./totp";

/** 10 random bytes = 80 bits = exactly 16 base32 characters, no padding and no bias. */
export const RECOVERY_CODE_BYTE_LENGTH = 10;
/** Characters in a current-format code once the dashes are stripped. */
export const RECOVERY_CODE_LENGTH = 16;
/** Characters in a legacy (pre-#1960, 40-bit) code once the dashes are stripped. */
export const LEGACY_RECOVERY_CODE_LENGTH = 8;

const KEYED_HASH_PREFIX = "hmac:";
const LEGACY_HASH_PREFIX = "sha256:";
const HASH_PURPOSE = "mfa_recovery_code";

/** `XXXX-XXXX-XXXX-XXXX` — 80 bits of entropy, grouped for easy manual transcription. */
export function generateRecoveryCode(): string {
  const encoded = base32Encode(randomBytes(RECOVERY_CODE_BYTE_LENGTH));

  return [
    encoded.slice(0, 4),
    encoded.slice(4, 8),
    encoded.slice(8, 12),
    encoded.slice(12, 16)
  ].join("-");
}

/** Uppercases and strips non-alphanumerics so a code is recognized whether or not the user retypes the dashes/case exactly as shown. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Resolves the pepper ring from `AUTH_MFA_RECOVERY_PEPPER_KEYS`: `keyId:base64`
 * pairs separated by commas, the FIRST key hashes new codes, ALL keys are
 * accepted when verifying (rotation). Each key is exactly 32 random bytes.
 * No default and no fallback. The ring must not share a key with
 * `AUTH_MFA_SECRET_ENCRYPTION_KEY`: a pepper that is also the TOTP encryption
 * key would make one leak expose both.
 */
export function resolveRecoveryPepperRing(
  env: NodeJS.ProcessEnv = process.env
): { ok: true; ring: KeyRing } | { ok: false; reason: string } {
  const ring = resolveKeyRing(
    "AUTH_MFA_RECOVERY_PEPPER_KEYS",
    { AUTH_MFA_RECOVERY_PEPPER_KEYS: env.AUTH_MFA_RECOVERY_PEPPER_KEYS },
    STRICT_KEY_RING_OPTIONS
  );

  if (!ring.ok) {
    return { ok: false, reason: ring.reason };
  }

  const encryptionKey = resolveMfaEncryptionKey(env);

  if (
    encryptionKey &&
    ring.keys.some((entry) => entry.key.equals(encryptionKey))
  ) {
    return {
      ok: false,
      reason:
        "AUTH_MFA_RECOVERY_PEPPER_KEYS must not share a key with AUTH_MFA_SECRET_ENCRYPTION_KEY."
    };
  }

  return { ok: true, ring };
}

/**
 * The stored form of a current-format code: `hmac:<keyId>:<hex>` under the
 * ring's ACTIVE (first) key. `principalId` is the HMAC domain (the recovery
 * code table is global, so there is no tenant to bind to; the person is the
 * narrowest scope a code has).
 */
export function hashRecoveryCode(
  code: string,
  principalId: string,
  ring: KeyRing
): string {
  const active = ring.keys[0];

  if (!active) {
    throw new Error("No usable recovery-code pepper ring.");
  }

  return `${KEYED_HASH_PREFIX}${keyedHash(
    normalizeRecoveryCode(code),
    { purpose: HASH_PURPOSE, tenantId: principalId },
    active
  )}`;
}

/**
 * The pre-#1960 stored form, `sha256:<hex>` of the normalized code with no key.
 * Kept ONLY so codes issued before the hardening stay recognised until they are
 * regenerated; nothing writes this format any more.
 */
export function hashLegacyRecoveryCode(code: string): string {
  return `${LEGACY_HASH_PREFIX}${createHash("sha256")
    .update(normalizeRecoveryCode(code))
    .digest("hex")}`;
}

export type RecoveryCodeLookup =
  /** `hashes` are the stored forms the presented code could have; try them in order. */
  | { status: "candidates"; hashes: string[] }
  /** A current-format code arrived but the pepper ring is unusable: fail closed. */
  | { status: "misconfigured" }
  /** Not a shape any code has ever had: nothing to look up. */
  | { status: "unrecognized" };

/**
 * What a presented code can match in storage. A legacy-length code yields the
 * legacy hash and needs no pepper; a current-length code yields one keyed hash
 * per ring key (active first, so a code issued under a rotated-out key still
 * verifies while that key stays in the ring). Any other length is refused
 * before any hashing.
 */
export function recoveryCodeLookup(
  code: string,
  principalId: string,
  env: NodeJS.ProcessEnv = process.env
): RecoveryCodeLookup {
  const normalized = normalizeRecoveryCode(code);

  if (normalized.length === LEGACY_RECOVERY_CODE_LENGTH) {
    return { status: "candidates", hashes: [hashLegacyRecoveryCode(code)] };
  }

  if (normalized.length !== RECOVERY_CODE_LENGTH) {
    return { status: "unrecognized" };
  }

  const resolved = resolveRecoveryPepperRing(env);

  if (!resolved.ok) {
    return { status: "misconfigured" };
  }

  return {
    status: "candidates",
    hashes: resolved.ring.keys.map(
      (entry) =>
        `${KEYED_HASH_PREFIX}${keyedHash(
          normalized,
          { purpose: HASH_PURPOSE, tenantId: principalId },
          entry
        )}`
    )
  };
}
