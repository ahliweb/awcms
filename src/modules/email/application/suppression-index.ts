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
 */
import type { SuppressionReason } from "../domain/suppression-validation";
import type {
  SuppressionFacts,
  SuppressionSource
} from "../domain/suppression-policy";

/**
 * Every suppression of the tenant, by stored recipient hash, with what the
 * precedence rule needs (`domain/suppression-policy.ts`). The dispatcher loads
 * it once per pass and decides per claimed row with the row's own immutable
 * `purpose`.
 */
export async function fetchSuppressionIndex(
  tx: Bun.SQL,
  tenantId: string
): Promise<Map<string, SuppressionFacts>> {
  const rows = (await tx`
    SELECT recipient_hash, reason, source FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId}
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
