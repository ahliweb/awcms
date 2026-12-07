/**
 * Which profile identifiers are protected at rest, and the two key rings that
 * protect them (ADR-0182, Issue #1704, release N).
 *
 * `national_id` (NIK) and `tax_id` (NPWP) are stored as an AES-256-GCM envelope
 * plus a keyed hash (lookup and uniqueness) beside the mask. `email`, `phone`
 * and `whatsapp` stay as they are (ADR-0179 covers delivery recipients and the
 * WhatsApp enqueue reads the phone in clear); `external_code` and `other` stay
 * plaintext, a named residual risk in the ADR.
 *
 * TWO rings, never one (ADR-0137 section 3):
 *
 *   `PROFILE_IDENTIFIER_ENCRYPTION_KEYS`  AES-256-GCM envelope of the value.
 *   `PROFILE_IDENTIFIER_HASH_KEYS`        HMAC key of the per-tenant lookup hash.
 *
 * Format of both: `keyId:base64` pairs separated by commas, the FIRST key
 * writes, ALL keys read, each exactly 32 random bytes. No default and no
 * plaintext fallback: without them a protected identifier can be neither
 * written nor looked up by its keyed hash (fail closed). The rings are required
 * only when a protected type is written; email, phone and WhatsApp identifiers
 * never need them, so an offline install that stores no NIK carries no secret
 * for it. The two rings must also share no key; the runtime enforces that here
 * and `config:validate` again, so a deployment started without the validator
 * still refuses. Spelled out in full in `resolveKeyRing`'s argument because the
 * env-coverage scanner finds variables by that spelling.
 */
import {
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRingResult
} from "../../../lib/security/field-encryption";
import {
  combineIdentifierRings,
  foreignIdentifierRings,
  type IdentifierRingsResult
} from "../../../lib/security/identifier-protection";
import type { IdentifierType } from "./identifier";

/** The profile identifier types stored as ciphertext plus a keyed hash. */
export const PROTECTED_PROFILE_IDENTIFIER_TYPES: readonly IdentifierType[] = [
  "national_id",
  "tax_id"
];

export function isProtectedProfileIdentifierType(
  type: IdentifierType
): boolean {
  return PROTECTED_PROFILE_IDENTIFIER_TYPES.includes(type);
}

/**
 * The binding purpose of a protected profile identifier: it names the dataset
 * and the type, so a NIK is not interchangeable with an NPWP, and neither with
 * a supplier's tax number, in either the AAD or the hash domain.
 */
export function profileIdentifierPurpose(type: IdentifierType): string {
  return `profile_identity.identifier.${type}`;
}

/** The encryption ring as the environment spells it, with no distinctness check (the validator words its own problem). */
export function resolveProfileIdentifierEncryptionRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    {
      PROFILE_IDENTIFIER_ENCRYPTION_KEYS: env.PROFILE_IDENTIFIER_ENCRYPTION_KEYS
    },
    STRICT_KEY_RING_OPTIONS
  );
}

/** The hash ring as the environment spells it, with no distinctness check. */
export function resolveProfileIdentifierHashRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "PROFILE_IDENTIFIER_HASH_KEYS",
    { PROFILE_IDENTIFIER_HASH_KEYS: env.PROFILE_IDENTIFIER_HASH_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

/** Both rings, checked: each must parse and they must share no key, with each other or with the other dataset's pair. */
export function resolveProfileIdentifierRings(
  env: NodeJS.ProcessEnv = process.env
): IdentifierRingsResult {
  return combineIdentifierRings(
    resolveProfileIdentifierEncryptionRingUnchecked(env),
    resolveProfileIdentifierHashRingUnchecked(env),
    "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    "PROFILE_IDENTIFIER_HASH_KEYS",
    foreignIdentifierRings("profile_identity", env)
  );
}
