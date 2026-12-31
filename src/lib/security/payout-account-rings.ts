/**
 * The two key rings that protect payout accounts (Issue #959, ADR-0137 sections 2
 * and 3): `HR_PAYOUT_ENCRYPTION_KEYS` encrypts the account number,
 * `HR_PAYOUT_HASH_KEYS` keys the hash that answers "is this the same account?".
 * `keyId:base64` pairs, the first key writes, every key reads, exactly 32 bytes,
 * no default and no plaintext fallback.
 *
 * It is here and not in `src/modules/hr-payroll/` because `config:validate` and
 * `security:readiness` read it, and nothing outside the module's own routes may
 * import the module (`tests/hr-payroll-module-contract.test.ts`). The names are
 * spelled out because the env-coverage scanner finds a variable by its spelling.
 */
import {
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRingResult
} from "./field-encryption";
import {
  combineIdentifierRings,
  foreignIdentifierRings,
  type IdentifierRingsResult
} from "./identifier-protection";

/** The encryption ring as the environment spells it, with no distinctness check. */
export function resolvePayoutEncryptionRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "HR_PAYOUT_ENCRYPTION_KEYS",
    { HR_PAYOUT_ENCRYPTION_KEYS: env.HR_PAYOUT_ENCRYPTION_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

/** The hash ring as the environment spells it, with no distinctness check. */
export function resolvePayoutHashRingUnchecked(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "HR_PAYOUT_HASH_KEYS",
    { HR_PAYOUT_HASH_KEYS: env.HR_PAYOUT_HASH_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

/**
 * Both rings, or why payout accounts cannot be used. They may share no key with
 * each other or with the rings of the two identifier datasets; every other secret
 * of the deployment is compared by `config:validate`.
 */
export function resolvePayoutAccountRings(
  env: NodeJS.ProcessEnv = process.env
): IdentifierRingsResult {
  return combineIdentifierRings(
    resolvePayoutEncryptionRingUnchecked(env),
    resolvePayoutHashRingUnchecked(env),
    "HR_PAYOUT_ENCRYPTION_KEYS",
    "HR_PAYOUT_HASH_KEYS",
    [
      ...foreignIdentifierRings("profile_identity", env),
      ...foreignIdentifierRings("procurement", env)
    ]
  );
}
