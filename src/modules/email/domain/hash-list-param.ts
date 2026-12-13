/**
 * The shape a hash list takes in a query, in a file that holds NO key material
 * and imports nothing (Issue #2062).
 *
 * It lives apart from `email-recipient-hash.ts`, and its PATH deliberately does
 * not say `email-recipient`, because the dispatcher needs this shape and must
 * stay key-free: `email:dispatch` is not granted
 * `EMAIL_RECIPIENT_HASH_KEYS`, `jobs:env-allowlist:check` proves it by the env
 * names its import graph reaches, and `email-recipient-hash.ts` resolves the
 * installed ring. Importing that module to reuse one `join` would have put the
 * ring in the dispatcher's graph and broken the proof; copying the join would
 * have given the invariant below two homes. So the invariant has one home, and
 * that home needs no keys.
 *
 * `email-recipient-hash.ts` re-exports this, so the callers that hold the ring
 * anyway are unchanged. `email-recipient-ring-source.test.ts` checks that
 * `suppression-index.ts` imports no path containing `email-recipient`, which is
 * why this name matters, and checks that THIS file imports nothing at all, so
 * the allowance it rests on cannot quietly become a way in.
 */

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
