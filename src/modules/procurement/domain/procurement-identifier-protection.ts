/**
 * The two key rings that protect supplier identifiers at rest (ADR-0182, Issue
 * #1704, release N).
 *
 * EVERY supplier identifier type is protected (`tax_id`, `business_id`,
 * `payment_ref`, `contact_ref`, `other`; owner decision 1), so the table has one
 * storage shape and the audited reveal one read path, instead of a column that
 * depends on the type. That goes beyond the NIK/NPWP wording the owner first
 * used, and the owner accepted it.
 *
 * TWO rings, never one (ADR-0137 section 3), separate from the profile_identity
 * pair so one leaked key bounds to one dataset:
 *
 *   `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS`  AES-256-GCM envelope of the value.
 *   `PROCUREMENT_IDENTIFIER_HASH_KEYS`        HMAC key of the per-tenant hash.
 *
 * Format and failure mode are the same as `profile_identity`'s pair: `keyId:base64`
 * pairs, FIRST key writes, ALL keys read, exactly 32 random bytes, no default,
 * no plaintext fallback, and the pair must share no key (checked here at
 * runtime and again by `config:validate`). Spelled out in full in
 * `resolveKeyRing`'s argument because the env-coverage scanner finds variables
 * by that spelling.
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
import type { SupplierIdentifierType } from "./procurement-types";

/**
 * The binding purpose of a protected supplier identifier. It names the dataset
 * and the type, so a supplier's tax number is not interchangeable with a
 * profile's NPWP, nor with its own payment reference, in the AAD or the hash.
 */
export function supplierIdentifierPurpose(
  type: SupplierIdentifierType
): string {
  return `procurement.supplier_identifier.${type}`;
}

/** The encryption ring as the environment spells it, with no distinctness check. */
export function resolveProcurementIdentifierEncryptionRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    {
      PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS:
        env.PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS
    },
    STRICT_KEY_RING_OPTIONS
  );
}

/** The hash ring as the environment spells it, with no distinctness check. */
export function resolveProcurementIdentifierHashRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "PROCUREMENT_IDENTIFIER_HASH_KEYS",
    {
      PROCUREMENT_IDENTIFIER_HASH_KEYS: env.PROCUREMENT_IDENTIFIER_HASH_KEYS
    },
    STRICT_KEY_RING_OPTIONS
  );
}

/** Both rings, checked: each must parse and they must share no key, with each other or with the other dataset's pair. */
export function resolveProcurementIdentifierRings(
  env: NodeJS.ProcessEnv = process.env
): IdentifierRingsResult {
  return combineIdentifierRings(
    resolveProcurementIdentifierEncryptionRingUnchecked(env),
    resolveProcurementIdentifierHashRingUnchecked(env),
    "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    "PROCUREMENT_IDENTIFIER_HASH_KEYS",
    foreignIdentifierRings("procurement", env)
  );
}
