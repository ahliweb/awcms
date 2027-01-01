/**
 * The key ring that encrypts per-node sync keys at rest (ADR-0200 section 2):
 * `keyId:base64` pairs, the first key writes, every key reads, exactly 32 random
 * bytes each, no default. It is for the web process and the later re-encryption
 * job only. Without a ring no node key is issued or accepted, and the shared
 * secret works as before. No route reads it yet.
 */
import {
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRingResult
} from "../../../lib/security/field-encryption";

export function resolveSyncNodeKeyRing(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "AWCMS_SYNC_NODE_ENCRYPTION_KEYS",
    {
      AWCMS_SYNC_NODE_ENCRYPTION_KEYS: env.AWCMS_SYNC_NODE_ENCRYPTION_KEYS
    },
    STRICT_KEY_RING_OPTIONS
  );
}
