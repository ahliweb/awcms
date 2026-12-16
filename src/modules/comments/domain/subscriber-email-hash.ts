/**
 * The keyed hash of a reply-subscription address (Issue #1663, ADR-0179 slice 3,
 * row 9).
 *
 * `awcms_comments_reply_subscriptions.subscriber_email_hash` is the de-duplication
 * key of a subscription (a unique expression index over tenant, thread, comment
 * and this value). Until slice 3 it was `sha256(address)` with no key, no tenant
 * and no purpose, so a dictionary of likely addresses confirmed one against a
 * database or backup copy. It is now `keyedHash(address, { purpose:
 * "comments.subscriber_email", tenantId }, key)` from the shared helper (ADR-0137
 * sections 2-3): HMAC-SHA256 under a SECRET ring (`COMMENTS_EMAIL_HASH_KEYS`),
 * stored as `keyId:hex`, the FIRST key writes and ALL keys are matched, so
 * rotation needs no schema change. The ring is separate from the encryption key
 * of the same table (`COMMENTS_SUBSCRIBER_ENCRYPTION_KEY`) and from every other
 * dataset's ring (ADR-0179 section 2: one leaked key exposes one dataset).
 *
 * ## Transition (ADR-0179 section 4)
 *
 * A row written before this slice carries the legacy value `sha256:<hex>`. A
 * subscribe therefore looks for the address under {@link SubscriberEmailHashes.all}
 * (one keyed candidate per ring key, then the legacy value) and rewrites a match
 * under the active key ("upgrade on touch"), so the de-duplication that the
 * unique index provides is not broken by the change of form. A WRITE never uses
 * the legacy value: with no usable ring there is no hash to write
 * ({@link subscriberEmailHashesFor} returns `null`) and the caller records no
 * subscription instead of falling back to an unkeyed one.
 *
 * Reply subscriptions are never confirmed by any code in this repository and the
 * retention job deletes an unconfirmed one after seven days
 * (`comments:retention`), so a legacy row leaves the table on its own within a
 * week of the job running; no bulk re-hash job is needed.
 *
 * This file is the ONLY place in the `comments` module that may compute the
 * unkeyed value, and nothing writes it
 * (`tests/comments-email-hash-coverage.test.ts`).
 */
import { createHash } from "node:crypto";

import {
  keyedHash,
  keyedHashCandidates,
  resolveKeyRing,
  STRICT_KEY_RING_OPTIONS,
  type KeyRing,
  type KeyRingResult
} from "../../../lib/security/field-encryption";

/** Separates this dataset's hashes from every other dataset's (and from the email module's). */
export const SUBSCRIBER_EMAIL_HASH_PURPOSE = "comments.subscriber_email";

/** What a caller keeps for one subscriber address. */
export type SubscriberEmailHashes = {
  /** What a new or upgraded row is WRITTEN under: the first (active) key. */
  primary: string;
  /** One keyed candidate per ring key, active first (always the ring's size). */
  keyed: string[];
  /** The pre-slice-3 unkeyed value, matched on READ only while legacy rows exist. */
  legacy: string;
  /** Every value an existing row may carry: `keyed` then `legacy`. */
  all: string[];
};

/** The ring as the environment spells it. The ONE place that names the variable. */
export function resolveCommentsEmailHashRing(
  env: NodeJS.ProcessEnv = process.env
): KeyRingResult {
  return resolveKeyRing(
    "COMMENTS_EMAIL_HASH_KEYS",
    { COMMENTS_EMAIL_HASH_KEYS: env.COMMENTS_EMAIL_HASH_KEYS },
    STRICT_KEY_RING_OPTIONS
  );
}

export function buildSubscriberEmailHashes(
  tenantId: string,
  normalizedEmail: string,
  ring: KeyRing
): SubscriberEmailHashes {
  const domain = { purpose: SUBSCRIBER_EMAIL_HASH_PURPOSE, tenantId };
  const keyed = keyedHashCandidates(normalizedEmail, domain, ring);
  const legacy = `sha256:${createHash("sha256").update(normalizedEmail).digest("hex")}`;

  return {
    primary: keyedHash(normalizedEmail, domain, ring.keys[0]!),
    keyed,
    legacy,
    all: [...keyed, legacy]
  };
}

/**
 * The hashes of one normalized address under the deployment's ring, or `null`
 * when no usable ring is configured. `null` is the fail-closed answer: the
 * caller records no subscription and writes nothing under an unkeyed hash.
 */
export function subscriberEmailHashesFor(
  tenantId: string,
  normalizedEmail: string,
  env: NodeJS.ProcessEnv = process.env
): SubscriberEmailHashes | null {
  const ring = resolveCommentsEmailHashRing(env);

  return ring.ok
    ? buildSubscriberEmailHashes(tenantId, normalizedEmail, ring)
    : null;
}

/** True for a value written before slice 3 (`sha256:` and 64 hex), the shape the upgrade on touch looks for. */
export function isLegacySubscriberEmailHash(stored: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(stored);
}

/**
 * What a stored value says about itself: the key id inside a keyed hash
 * (`k1:ab12...`), `"legacy"` for the unkeyed value, `null` for anything else.
 * Labels only: a key id is a short label, not key material.
 */
export function subscriberEmailHashKeyId(stored: string): string | null {
  if (isLegacySubscriberEmailHash(stored)) return "legacy";

  const match = /^([a-z0-9]{1,8}):[0-9a-f]{64}$/.exec(stored);

  return match ? match[1]! : null;
}
