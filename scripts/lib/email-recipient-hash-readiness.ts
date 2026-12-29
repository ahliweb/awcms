/**
 * The readiness evidence for the keyed email recipient hash (Issue #1663,
 * ADR-0179 sections 3 and 5): "no row on a key id missing from the ring".
 *
 * Four tables store a HASH of a recipient address and nothing else about it
 * (the suppression list, provider events, the test-recipient allow-list, and the
 * removed suppressed addresses of the newsletter, Issue #2449), and a fifth, the
 * outbox, stores it beside the address. A row carries its key id in
 * the value (`k1:<hex>`), the pre-#1663 unkeyed value carries none (`legacy`).
 * Dual-read matches a row only while its key id is in the ring, so a row on a
 * missing id can NEVER match again: for the suppression list that is an opt-out
 * or a complaint silently stopping to suppress, and for the newsletter a removed
 * address that can be written to again. A key id may be retired only
 * when this reports zero rows on it (ADR-0137 section 2).
 *
 * Two proofs, because a count alone is blind to the one rotation mistake that
 * matters (audit M-1 of #1269): an id REUSED for different material passes a
 * comparison of ids while every old row stays shut. So the counts are joined by a
 * material probe over the outbox, the one table that still has the address: it
 * recomputes one stored hash per key id and reports the ids that do not match.
 *
 * Counts and key ids only, never a hash, an address or a key.
 */
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  keyedHash,
  type KeyRingResult
} from "../../src/lib/security/field-encryption";
import { EMAIL_RECIPIENT_HASH_PURPOSE } from "../../src/modules/email/domain/email-recipient-hash";
import { normalizeIdentifierValue } from "../../src/modules/profile-identity/domain/identifier";

/** What `countEmailRecipientHashesByKeyId` buckets a value that is neither keyed nor the unkeyed shape (an erasure sentinel). */
export const EMAIL_HASH_OTHER_BUCKET = "other";
export const EMAIL_HASH_LEGACY_BUCKET = "legacy";

/**
 * Rows per key id across the five tables, for one tenant. `legacy` is the
 * unkeyed shape, `other` anything else (an erased row). The outbox counts only
 * rows that can still be sent (`queued`, `retry_wait`, `sending`): a finished
 * message is history, and the retention purge removes it.
 */
export async function countEmailRecipientHashesByKeyId(
  sql: Bun.SQL,
  tenantId: string
): Promise<Record<string, number>> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT CASE
                 WHEN h ~ '^[0-9a-f]{64}$' THEN 'legacy'
                 WHEN h ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$' THEN split_part(h, ':', 1)
                 ELSE 'other'
               END AS key_id,
               count(*)::int AS rows
        FROM (
          SELECT recipient_hash AS h FROM awcms_email_suppression_list
            WHERE tenant_id = ${tenantId}
          UNION ALL
          SELECT recipient_hash FROM awcms_email_provider_events
            WHERE tenant_id = ${tenantId}
          UNION ALL
          SELECT recipient_hash FROM awcms_email_test_recipients
            WHERE tenant_id = ${tenantId}
          UNION ALL
          SELECT email_hash FROM awcms_newsletter_subscribers
            WHERE tenant_id = ${tenantId} AND email_hash IS NOT NULL
          UNION ALL
          SELECT to_address_hash FROM awcms_email_messages
            WHERE tenant_id = ${tenantId}
              AND status IN ('queued', 'retry_wait', 'sending')
        ) AS stored
        GROUP BY 1
      `) as { key_id: string; rows: number }[];

      return Object.fromEntries(rows.map((row) => [row.key_id, row.rows]));
    },
    { workClass: "maintenance" }
  );
}

/**
 * The key ids whose stored outbox hash does NOT recompute from the address
 * beside it under the configured key of that id, for one tenant: the id was
 * reused for different material. One most-recent row per key id; a row whose
 * address was erased (no `@`) is skipped, not counted as a mismatch.
 */
export async function probeEmailRecipientHashMaterial(
  sql: Bun.SQL,
  tenantId: string,
  ring: Extract<KeyRingResult, { ok: true }>
): Promise<string[]> {
  const mismatched = await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const samples = (await tx`
        SELECT DISTINCT ON (split_part(to_address_hash, ':', 1))
               to_address, to_address_hash
        FROM awcms_email_messages
        WHERE tenant_id = ${tenantId}
          AND to_address_hash ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$'
          AND position('@' in to_address) > 0
        ORDER BY split_part(to_address_hash, ':', 1), created_at DESC
      `) as { to_address: string; to_address_hash: string }[];
      const bad: string[] = [];

      for (const sample of samples) {
        const keyId = sample.to_address_hash.split(":")[0]!;
        const key = ring.keys.find((candidate) => candidate.id === keyId);

        // An id the ring lacks is reported by the count, not here.
        if (!key) continue;

        const recomputed = keyedHash(
          normalizeIdentifierValue("email", sample.to_address),
          { purpose: EMAIL_RECIPIENT_HASH_PURPOSE, tenantId },
          key
        );

        if (recomputed !== sample.to_address_hash) bad.push(keyId);
      }

      return bad;
    },
    { workClass: "maintenance" }
  );

  return mismatched;
}

export type EmailRecipientReadinessVerdict = {
  status: "pass" | "fail";
  evidence: string;
};

/**
 * Pure: turns the counts (and the material probe) into the verdict.
 *
 * FAIL when a row is on a key id the ring does not carry (it can never match),
 * when a key id's material does not recompute, or when email is on in production
 * with no usable ring at all. PASS otherwise, and the evidence says how many rows
 * are still on the legacy value or on a non-active key, which is what stands
 * between an operator and retiring that key.
 */
export function evaluateEmailRecipientHashReadiness(input: {
  ring: KeyRingResult;
  /** Rows per key id (`legacy` and `other` are buckets, not ids). */
  counts: Readonly<Record<string, number>>;
  /** Key ids whose material does not recompute. */
  mismatchedKeyIds: readonly string[];
  /** `APP_ENV=production` and `EMAIL_ENABLED=true`. */
  ringRequired: boolean;
}): EmailRecipientReadinessVerdict {
  const { ring, counts } = input;
  const keyedIds = Object.keys(counts).filter(
    (id) => id !== EMAIL_HASH_LEGACY_BUCKET && id !== EMAIL_HASH_OTHER_BUCKET
  );
  const summary =
    Object.entries(counts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, rows]) => `${id}=${rows}`)
      .join(", ") || "no hash rows";

  if (!ring.ok) {
    if (keyedIds.length > 0) {
      return {
        status: "fail",
        evidence: `EMAIL_RECIPIENT_HASH_KEYS is unset or invalid, but rows are keyed under key id(s) ${keyedIds.sort().join(", ")} (rows per key id: ${summary}): none of them can match, so a suppression stops suppressing. Restore the ring.`
      };
    }

    return input.ringRequired
      ? {
          status: "fail",
          evidence:
            "EMAIL_ENABLED=true in production with no usable EMAIL_RECIPIENT_HASH_KEYS: the outbox, the suppression list and provider events refuse to write (config:validate fails the same way)."
        }
      : {
          status: "pass",
          evidence: `No keyed rows and no ring (rows per key id: ${summary}); the ring is not required while email is off or outside production.`
        };
  }

  const ringIds = ring.keys.map((key) => key.id);
  const missing = keyedIds.filter((id) => !ringIds.includes(id)).sort();

  if (missing.length > 0) {
    return {
      status: "fail",
      evidence: `${missing.length} key id(s) on stored recipient hashes are missing from EMAIL_RECIPIENT_HASH_KEYS (${missing.join(", ")}; rows per key id: ${summary}): those rows can never match again, and a suppression on one silently stops suppressing. Put the key back under its ORIGINAL id; a key id is retired only when its count is zero in the database and in every retained backup.`
    };
  }

  if (input.mismatchedKeyIds.length > 0) {
    return {
      status: "fail",
      evidence: `A sample outbox hash under key id(s) ${[...input.mismatchedKeyIds].sort().join(", ")} does not recompute from its address under the configured key of that id: the id was reused for different material, so the rows under it are shut. Restore the original key under its original id and give the new key a NEW id.`
    };
  }

  const active = ringIds[0]!;
  const notActive = Object.entries(counts)
    .filter(([id]) => id !== active && id !== EMAIL_HASH_OTHER_BUCKET)
    .reduce((sum, [, rows]) => sum + rows, 0);

  return {
    status: "pass",
    evidence:
      notActive > 0
        ? `Every keyed row is under a key id the ring carries (rows per key id: ${summary}). ${notActive} row(s) are on the legacy value or a non-active key: they still match, and an old key may be removed from the ring only when its count reaches zero.`
        : `Every row is under the active key "${active}" (rows per key id: ${summary}).`
  };
}
