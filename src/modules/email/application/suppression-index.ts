/**
 * The dispatcher's read of the suppression list, in a file that imports NOTHING
 * from the recipient-hash ring (Issue #1663, ADR-0179 sections 2 and 4.4).
 *
 * `email:dispatch` is the one job that SENDS, and it stays key-free: it holds
 * no `EMAIL_RECIPIENT_HASH_KEYS`, so it cannot compute the candidate hashes of
 * an address and can only compare the hash a queued message carries with the
 * hash a suppression carries, by equality. That is sound only because every
 * WRITE of a suppression (`suppression-directory.ts`) cancels the queued
 * messages of the address under every form it may carry, and every ENQUEUE
 * checks every form; this index is the backstop behind them, not the control.
 *
 * Keep this file free of imports from `../domain/email-recipient-hash` and from
 * any module that imports it: `jobs:env-allowlist:check` proves `email:dispatch`
 * does not reach the ring, and an import here would break that proof.
 * `../domain/hash-list-param` is NOT that module: it holds the shape
 * a hash list takes in a query and nothing else, reads no env and imports
 * nothing, which is why the invariant could be shared instead of copied
 * (Issue #2062).
 */
import { emailRecipientHashListParam } from "../domain/hash-list-param";
import type { SuppressionReason } from "../domain/suppression-validation";
import type {
  SuppressionFacts,
  SuppressionSource
} from "../domain/suppression-policy";

/**
 * The suppressions of the tenant that concern THE GIVEN stored hashes, with
 * what the precedence rule needs (`domain/suppression-policy.ts`). The
 * dispatcher loads it once per claimed batch and decides per claimed row with
 * the row's own immutable `purpose`.
 *
 * Issue #2062: it used to read every suppression of the tenant. The dispatcher
 * only ever asks about the `to_address_hash` of the rows it claimed -- at most
 * `EMAIL_DISPATCH_DEFAULT_LIMIT` (25) of them, often one -- so a tenant whose
 * bounces and unsubscribes had accumulated paid for all of them to send one
 * late message. Filtering in the database is a narrowing of the READ only: a
 * hash that is absent from the answer is not suppressed, which is exactly what
 * a missing map entry meant before.
 *
 * The hashes come from the claimed rows themselves, so this file still computes
 * no hash and needs no ring.
 *
 * An empty list means there is nothing to ask about, so no row can match and
 * the query is skipped.
 */
export async function fetchSuppressionIndex(
  tx: Bun.SQL,
  tenantId: string,
  storedHashes: readonly string[]
): Promise<Map<string, SuppressionFacts>> {
  if (storedHashes.length === 0) {
    return new Map();
  }

  const listParam = emailRecipientHashListParam({ all: storedHashes });

  const rows = (await tx`
    SELECT recipient_hash, reason, source FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${listParam}, ','))
  `) as {
    recipient_hash: string;
    reason: SuppressionReason;
    source: SuppressionSource;
  }[];

  return new Map(
    rows.map((row) => [
      row.recipient_hash,
      { reason: row.reason, source: row.source }
    ])
  );
}
