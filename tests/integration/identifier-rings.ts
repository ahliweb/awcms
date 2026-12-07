/**
 * Four DISTINCT identifier-protection key rings for a test (ADR-0182, Issue
 * #1704): a pair per dataset (profile_identity, procurement), generated at run
 * time so no key is ever a committed literal. Installing them in `process.env`
 * is what lets the route handlers (which read the environment) store a
 * protected identifier; removing them is what the "no ring, 503" tests do.
 */
import { randomBytes } from "node:crypto";

export const IDENTIFIER_RING_NAMES = [
  "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
  "PROFILE_IDENTIFIER_HASH_KEYS",
  "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
  "PROCUREMENT_IDENTIFIER_HASH_KEYS"
] as const;

export type IdentifierRingName = (typeof IDENTIFIER_RING_NAMES)[number];

/** One ring spelled the way the environment does: `keyId:base64`, 32 random bytes per key. */
export function randomRing(keyIds: readonly string[]): string {
  return keyIds
    .map((id) => `${id}:${randomBytes(32).toString("base64")}`)
    .join(",");
}

/** A fresh, fully distinct set of the four rings (one key each). */
export function freshIdentifierRingEnv(): Record<IdentifierRingName, string> {
  return {
    PROFILE_IDENTIFIER_ENCRYPTION_KEYS: randomRing(["k1"]),
    PROFILE_IDENTIFIER_HASH_KEYS: randomRing(["h1"]),
    PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS: randomRing(["k1"]),
    PROCUREMENT_IDENTIFIER_HASH_KEYS: randomRing(["h1"])
  };
}

/**
 * Installs the given rings in `process.env` and returns the function that puts
 * the previous values back (an absent variable is deleted, not set to "").
 */
export function installIdentifierRings(
  rings: Partial<Record<IdentifierRingName, string>> = freshIdentifierRingEnv()
): () => void {
  const previous = new Map<string, string | undefined>();

  for (const name of IDENTIFIER_RING_NAMES) {
    previous.set(name, process.env[name]);

    const value = rings[name];

    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
