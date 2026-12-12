/**
 * The keyed hash of an email recipient address (Issue #1663, ADR-0179).
 *
 * Several `email` tables store a HASH of a recipient address instead of the
 * address, and two of them (the suppression list, the test-recipient
 * allow-list) store nothing else about it. Until #1663 the hash was
 * `sha256(lowercase(trim(address)))`: no key, no tenant, no purpose. A
 * dictionary of likely addresses recovers an address from a database or backup
 * copy, and those rows hold no plaintext, so the weakness could never be
 * migrated away later (ADR-0133 section 5.6 learnt the same for phone numbers).
 *
 * The hash is therefore `keyedHash(address, { purpose: "email.recipient",
 * tenantId }, key)` from the shared helper (ADR-0137 sections 2-3): HMAC-SHA256
 * under a SECRET ring (`EMAIL_RECIPIENT_HASH_KEYS`), stored as `keyId:hex`, the
 * FIRST key writes and ALL keys are read, so rotation needs no schema change.
 * The purpose is shared by every `email` table that hashes a recipient, so
 * those tables stay joinable, and differs from every other dataset's purpose, so
 * the same address in two datasets (or two tenants) gives unrelated values.
 *
 * ## Transition (ADR-0179 section 4)
 *
 * A row written before this slice carries the legacy value: 64 lower-case hex,
 * no key id. A LOOKUP therefore matches {@link EmailRecipientHashes.all}: one
 * candidate per ring key plus the legacy unkeyed value. A WRITE never uses the
 * legacy value: with no usable ring there is no hash to write
 * ({@link emailRecipientHashesFor} returns `null`), and the caller refuses
 * instead of falling back to an unkeyed hash. A legacy row is rewritten under
 * the active key the next time the application sees the raw address and matches
 * it ("upgrade on touch"); a row that is never touched stays as weak as it was,
 * not weaker.
 *
 * ## Who holds the ring (ADR-0179 section 2, amended by slice 2b)
 *
 * The request role, and ONLY the cron jobs that ENQUEUE mail (the CRM follow-up
 * dispatcher, the omnichannel SLA job and the domain-event dispatcher, whose
 * consumers may enqueue): an enqueue must write the keyed value and must check
 * the suppression list under every candidate, and a job that cannot compute them
 * can neither. `email:dispatch`, the one job that SENDS, stays key-free: its
 * suppression re-check compares stored hashes by equality
 * (`fetchSuppressionIndex`, a file that imports nothing from here), and the
 * cancel-on-suppress guard of `suppression-directory` keeps that sound (ADR-0179
 * section 4.4).
 *
 * This file never reads the environment. The ring comes from the source a
 * composition root installed (`email-recipient-ring-source.ts`); the one file
 * that names the variable is `email-recipient-ring-env.ts`, so
 * `jobs:env-allowlist:check` proves exactly which jobs reach the ring.
 *
 * This file is the ONLY place in the covered files that may compute the unkeyed
 * hash (`tests/email-recipient-hash-coverage.test.ts`), and nothing writes it:
 * the legacy value exists here only so a LOOKUP can still match an old row.
 */
import {
  keyedHash,
  keyedHashCandidates,
  type KeyRing
} from "../../../lib/security/field-encryption";
import { hashIdentifierValue } from "../../profile-identity/domain/identifier";
import { resolveInstalledEmailRecipientRing } from "./email-recipient-ring-source";

/** Shared by every `email` table that hashes a recipient address. */
export const EMAIL_RECIPIENT_HASH_PURPOSE = "email.recipient";

/** What a caller keeps for one recipient. */
export type EmailRecipientHashes = {
  /** What a new or upgraded row is WRITTEN under: the first (active) key. */
  primary: string;
  /** One keyed candidate per ring key, active first (always the ring's size, so timing never says which key wrote a row). */
  keyed: string[];
  /** The pre-#1663 unkeyed value, matched on READ only while legacy rows exist. */
  legacy: string;
  /** Every value an existing row may carry: `keyed` then `legacy`. */
  all: string[];
};

/**
 * What a write and a lookup need of an address's forms: the one to write and
 * every one that may already be stored. {@link EmailRecipientHashes} satisfies
 * it; an event whose raw address is gone can still supply it from its own keyed
 * hash.
 */
export type EmailRecipientForms = Pick<EmailRecipientHashes, "primary" | "all">;

export function buildEmailRecipientHashes(
  tenantId: string,
  normalizedAddress: string,
  ring: KeyRing
): EmailRecipientHashes {
  const domain = { purpose: EMAIL_RECIPIENT_HASH_PURPOSE, tenantId };
  const keyed = keyedHashCandidates(normalizedAddress, domain, ring);
  const legacy = hashIdentifierValue(normalizedAddress);

  return {
    primary: keyedHash(normalizedAddress, domain, ring.keys[0]!),
    keyed,
    legacy,
    all: [...keyed, legacy]
  };
}

/** Thrown by the enqueue paths when no usable ring is configured: a configuration error, never a reason to write an unkeyed hash. */
export class EmailRecipientRingUnavailableError extends Error {
  readonly code = "KEY_RING_UNAVAILABLE";

  constructor() {
    super("EMAIL_RECIPIENT_HASH_KEYS is not set or not a valid key ring.");
    this.name = "EmailRecipientRingUnavailableError";
  }
}

/**
 * Whether a usable ring is installed. Asked BEFORE any statement by the callers
 * that must answer without throwing (the routes, the ports, the public form), so
 * the refusal never has to be caught around an open transaction.
 */
export function isEmailRecipientRingAvailable(): boolean {
  return resolveInstalledEmailRecipientRing().ok;
}

/** The installed ring, or the typed error: for a caller that has no honest way to carry on without it. */
export function requireEmailRecipientRing(): KeyRing {
  const ring = resolveInstalledEmailRecipientRing();

  if (!ring.ok) throw new EmailRecipientRingUnavailableError();

  return ring;
}

/**
 * The hashes of one normalised address under the deployment's ring, or `null`
 * when no usable ring is configured. `null` is the fail-closed answer: a caller
 * that WRITES refuses (a clear configuration error), and a caller that only
 * looks something up treats it as "not found".
 */
export function emailRecipientHashesFor(
  tenantId: string,
  normalizedAddress: string
): EmailRecipientHashes | null {
  const ring = resolveInstalledEmailRecipientRing();

  return ring.ok
    ? buildEmailRecipientHashes(tenantId, normalizedAddress, ring)
    : null;
}

/**
 * True for a value written before #1663 (64 hex, no key id): the shape a row
 * still on the unkeyed hash carries, and the one the upgrade-on-touch looks for.
 */
export function isLegacyEmailRecipientHash(stored: string): boolean {
  return /^[0-9a-f]{64}$/.test(stored);
}

/**
 * What a stored value says about itself: the key id inside a keyed hash
 * (`k1:ab12...`), `"legacy"` for the pre-#1663 unkeyed value, `null` for
 * anything else (an erasure sentinel, a malformed value). Counts and labels
 * only: a key id is a short label, not key material.
 */
export function emailRecipientHashKeyId(stored: string): string | null {
  if (isLegacyEmailRecipientHash(stored)) return "legacy";

  const match = /^([a-z0-9]{1,8}):[0-9a-f]{64}$/.exec(stored);

  return match ? match[1]! : null;
}

/** True when ANY form of the address (every ring key, and the legacy value) is in `stored`. */
export function matchesAnyRecipientForm(
  stored: ReadonlySet<string>,
  hashes: EmailRecipientHashes
): boolean {
  return hashes.all.some((candidate) => stored.has(candidate));
}

/**
 * The form a hash list takes in a query: `recipient_hash = ANY(
 * string_to_array(${text}, ','))`. A Bun.SQL array binding arrives as
 * comma-joined text (22P02) and cannot carry NULL, so the list is one text
 * value; a hash is `keyId:hex` or 64 hex and can never contain a comma.
 */
export function emailRecipientHashListParam(hashes: {
  // `readonly` so a caller holding a read-only candidate list can reuse this
  // instead of re-joining; the function only reads.
  all: readonly string[];
}): string {
  return hashes.all.join(",");
}
