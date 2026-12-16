/**
 * Key rotation for the contact points of `crm_leads` (Issue #1683, ADR-0153
 * section 5, ADR-0137 section 3, ADR-0179).
 *
 * A contact point is stored as ciphertext (`value_encrypted`, ring
 * `CRM_LEADS_ENCRYPTION_KEYS`), a per-tenant, per-kind keyed hash (`value_hash`,
 * ring `CRM_LEADS_HASH_KEYS`) and a masked form. A row is written once and never
 * re-keyed by the runtime, so before this job an old key could be ADDED to a
 * ring but never retired. This moves every live row whose ciphertext or hash is
 * not under the ACTIVE (first) key of its ring onto it; all ring keys still
 * read, so the ring must still contain the old keys while it runs.
 *
 * ## Which role runs it
 *
 * `awcms_crm_lead_rekey` (sql/954), a dedicated login: it reads the contact
 * columns and may rewrite exactly `value_encrypted` and `value_hash` of a live
 * row, through a value-bounded exception in the guard trigger. `awcms_app` and
 * `awcms_worker` are refused that write by the database on purpose.
 *
 * ## Contract
 *
 * - Idempotent and resumable: progress is the data (a re-keyed row no longer
 *   matches the selection) plus a keyset cursor within a run.
 * - Batched: one transaction per batch of at most {@link CONTACT_POINT_REKEY_DEFAULT_LIMIT}
 *   rows, one tenant per transaction (`app.current_tenant_id`), so one tenant's
 *   rows never share a transaction with another's.
 * - Race-safe: `FOR UPDATE` plus a compare-and-swap on the exact old
 *   ciphertext AND hash, so a contact point revoked, erased or rekeyed by
 *   someone else in between is never overwritten (an erased row is not even
 *   visible to the role).
 * - Verified: the stored hash is re-derived from the decrypted value under its
 *   own key when that key is still in the ring, and a row whose stored hash does
 *   not match its own ciphertext is reported and left untouched; the new
 *   ciphertext is decrypted again before it is written. A row that cannot be
 *   decrypted under the ring is counted and left untouched.
 * - Never writes plaintext or an unkeyed value, never logs a contact value, a
 *   ciphertext, a hash or a key: only counts and key ids.
 * - The unique index `(tenant_id, lead_id, value_hash)` of live rows: after a
 *   rotation the same value can sit twice on one lead (once under the old hash,
 *   once under the new, because a hash under another key never collides). The
 *   job does NOT guess which copy to drop; it leaves the older copy where it is
 *   and counts it in `blockedDuplicates`, because the old key cannot be retired
 *   until staff revoke one of the two.
 * - `ciphertext AAD` (purpose, tenant, row id) is unchanged, so only the key id,
 *   IV and tag of a re-encrypted value differ.
 */
import {
  decryptFieldToString,
  encryptField,
  envelopeKeyId,
  hashesEqual,
  keyedHash,
  keyedHashPrimary,
  type FieldContext,
  type HashDomain
} from "../../../lib/security/field-encryption";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  CONTACT_POINT_AAD_PURPOSE,
  CRM_LEADS_MODULE_KEY,
  contactPointHashPurpose,
  type ContactPointKind
} from "../domain/crm-leads-constants";
import type { CrmLeadsRings } from "../domain/crm-leads-config";

export const CONTACT_POINT_REKEY_DEFAULT_LIMIT = 200;
export const CONTACT_POINT_REKEY_DEFAULT_MAX_BATCHES = 1000;

/** The columns of one contact point the job reads; `value_masked` is deliberately absent. */
export type ContactPointRekeyRow = {
  id: string;
  lead_id: string;
  kind: string;
  platform: string | null;
  value_encrypted: string;
  value_hash: string;
  revoked_at: Date | null;
};

export type ContactPointRekeyPlan =
  | { outcome: "current" }
  | { outcome: "undecryptable" }
  | { outcome: "hash_mismatch" }
  | { outcome: "rekey"; valueEncrypted: string; valueHash: string };

/** The key id a stored `keyId:hex` hash carries, or null if it has no such prefix. */
export function hashKeyId(valueHash: string): string | null {
  const separator = valueHash.indexOf(":");

  return separator > 0 ? valueHash.slice(0, separator) : null;
}

/**
 * Decides what to write for one row, without touching the database. Pure: it
 * decrypts under the ring, re-derives the stored hash to check it, and derives
 * the new ciphertext and hash. The decrypted value never leaves this function.
 */
export function planContactPointRekey(
  row: ContactPointRekeyRow,
  tenantId: string,
  rings: CrmLeadsRings
): ContactPointRekeyPlan {
  const context: FieldContext = {
    purpose: CONTACT_POINT_AAD_PURPOSE,
    tenantId,
    rowId: row.id
  };
  const domain: HashDomain = {
    purpose: contactPointHashPurpose(
      row.kind as ContactPointKind,
      row.platform
    ),
    tenantId
  };
  let plaintext: string;

  try {
    plaintext = decryptFieldToString(
      row.value_encrypted,
      context,
      rings.encryption
    );
  } catch {
    return { outcome: "undecryptable" };
  }

  // The stored hash must be the hash of THIS ciphertext's value whenever its own
  // key is still in the ring; otherwise the row is corrupt or tampered with and
  // the job must not launder it under a fresh key.
  const storedKeyId = hashKeyId(row.value_hash);
  const storedKey = rings.hash.keys.find((key) => key.id === storedKeyId);

  if (
    storedKey !== undefined &&
    !hashesEqual(keyedHash(plaintext, domain, storedKey), row.value_hash)
  ) {
    return { outcome: "hash_mismatch" };
  }

  const activeEncryptionKeyId = rings.encryption.keys[0]!.id;
  const valueEncrypted =
    envelopeKeyId(row.value_encrypted) === activeEncryptionKeyId
      ? row.value_encrypted
      : encryptField(plaintext, context, rings.encryption);
  const valueHash = keyedHashPrimary(plaintext, domain, rings.hash);

  if (valueEncrypted === row.value_encrypted && valueHash === row.value_hash) {
    return { outcome: "current" };
  }

  // The new ciphertext must read back to the same value before it is written.
  try {
    if (
      decryptFieldToString(valueEncrypted, context, rings.encryption) !==
      plaintext
    ) {
      return { outcome: "undecryptable" };
    }
  } catch {
    return { outcome: "undecryptable" };
  }

  return { outcome: "rekey", valueEncrypted, valueHash };
}

export type RekeyContactPointsBatchResult = {
  /** Rows rewritten (or, in a dry run, rows that WOULD be). */
  converted: number;
  /** Rows whose ciphertext could not be decrypted under the ring; left untouched. */
  undecryptable: number;
  /** Rows whose stored hash does not match their own ciphertext; left untouched. */
  hashMismatch: number;
  /** Rows whose new hash would collide with another live copy on the same lead; left untouched. */
  blockedDuplicates: number;
  /** Rows changed, revoked or erased by someone else between the read and the write; left as they are. */
  raced: number;
  scanned: number;
  complete: boolean;
  lastId: string | null;
};

type SelectedRow = ContactPointRekeyRow;

/**
 * One batch inside an open transaction of ONE tenant (`app.current_tenant_id`
 * already set by the caller). Exported so a test can drive it with a recording
 * transaction; production code goes through {@link rekeyContactPointsBatch}.
 */
export async function rekeyContactPointsInTransaction(
  tx: Bun.SQL,
  tenantId: string,
  rings: CrmLeadsRings,
  options: { afterId?: string | null; limit?: number; dryRun?: boolean } = {}
): Promise<RekeyContactPointsBatchResult> {
  const limit = options.limit ?? CONTACT_POINT_REKEY_DEFAULT_LIMIT;
  const afterId = options.afterId ?? null;
  const dryRun = options.dryRun === true;
  const activeEncryptionKeyId = rings.encryption.keys[0]!.id;
  const activeHashKeyId = rings.hash.keys[0]!.id;
  // Filtering, ordering and the bound are in SQL, so a run over more rows than
  // one batch finishes and a row that fails does not stop the rest.
  const rows = (
    dryRun
      ? await tx`
          SELECT id, lead_id, kind, platform, value_encrypted, value_hash, revoked_at
          FROM awcms_crm_lead_contact_points
          WHERE tenant_id = ${tenantId}
            AND erased_at IS NULL
            AND value_encrypted IS NOT NULL
            AND value_hash IS NOT NULL
            AND (split_part(value_encrypted, ':', 2) <> ${activeEncryptionKeyId}
                 OR split_part(value_hash, ':', 1) <> ${activeHashKeyId})
            AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
          ORDER BY id
          LIMIT ${limit}
        `
      : await tx`
          SELECT id, lead_id, kind, platform, value_encrypted, value_hash, revoked_at
          FROM awcms_crm_lead_contact_points
          WHERE tenant_id = ${tenantId}
            AND erased_at IS NULL
            AND value_encrypted IS NOT NULL
            AND value_hash IS NOT NULL
            AND (split_part(value_encrypted, ':', 2) <> ${activeEncryptionKeyId}
                 OR split_part(value_hash, ':', 1) <> ${activeHashKeyId})
            AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
          ORDER BY id
          LIMIT ${limit}
          FOR UPDATE
        `
  ) as SelectedRow[];

  let converted = 0;
  let undecryptable = 0;
  let hashMismatch = 0;
  let blockedDuplicates = 0;
  let raced = 0;

  for (const row of rows) {
    const plan = planContactPointRekey(row, tenantId, rings);

    if (plan.outcome === "current") continue;

    if (plan.outcome === "undecryptable") {
      undecryptable += 1;
      continue;
    }

    if (plan.outcome === "hash_mismatch") {
      hashMismatch += 1;
      continue;
    }

    // A live copy of the same value under the NEW hash on the same lead would
    // trip the one-live-copy index: leave this row, report it.
    if (row.revoked_at === null) {
      const duplicates = (await tx`
        SELECT 1 AS present
        FROM awcms_crm_lead_contact_points
        WHERE tenant_id = ${tenantId}
          AND lead_id = ${row.lead_id}
          AND id <> ${row.id}
          AND value_hash = ${plan.valueHash}
          AND revoked_at IS NULL
          AND erased_at IS NULL
        LIMIT 1
      `) as { present: number }[];

      if (duplicates.length > 0) {
        blockedDuplicates += 1;
        continue;
      }
    }

    if (dryRun) {
      converted += 1;
      continue;
    }

    // Compare-and-swap on the exact old values: a row revoked, erased or
    // rewritten by someone else since the read is never overwritten.
    const updated = (await tx`
      UPDATE awcms_crm_lead_contact_points
      SET value_encrypted = ${plan.valueEncrypted},
          value_hash = ${plan.valueHash}
      WHERE tenant_id = ${tenantId}
        AND id = ${row.id}
        AND erased_at IS NULL
        AND value_encrypted = ${row.value_encrypted}
        AND value_hash = ${row.value_hash}
      RETURNING id
    `) as { id: string }[];

    if (updated.length === 0) {
      raced += 1;
    } else {
      converted += updated.length;
    }
  }

  return {
    converted,
    undecryptable,
    hashMismatch,
    blockedDuplicates,
    raced,
    scanned: rows.length,
    complete: rows.length < limit,
    lastId: rows.length > 0 ? rows[rows.length - 1]!.id : afterId
  };
}

export async function rekeyContactPointsBatch(
  sql: Bun.SQL,
  tenantId: string,
  rings: CrmLeadsRings,
  options: { afterId?: string | null; limit?: number; dryRun?: boolean } = {}
): Promise<RekeyContactPointsBatchResult> {
  return withTenantOrThrow(
    sql,
    tenantId,
    (tx) => rekeyContactPointsInTransaction(tx, tenantId, rings, options),
    { workClass: "maintenance" }
  );
}

export type RekeyContactPointsTenantResult = Omit<
  RekeyContactPointsBatchResult,
  "complete" | "lastId"
> & {
  /** False when the batch bound or the abort signal stopped the tenant before it ran out of rows. */
  complete: boolean;
  batches: number;
};

export async function rekeyContactPointsForTenant(
  sql: Bun.SQL,
  tenantId: string,
  rings: CrmLeadsRings,
  options: {
    limit?: number;
    maxBatches?: number;
    dryRun?: boolean;
    signal?: AbortSignal;
    correlationId?: string;
  } = {}
): Promise<RekeyContactPointsTenantResult> {
  const maxBatches =
    options.maxBatches ?? CONTACT_POINT_REKEY_DEFAULT_MAX_BATCHES;
  const total: RekeyContactPointsTenantResult = {
    converted: 0,
    undecryptable: 0,
    hashMismatch: 0,
    blockedDuplicates: 0,
    raced: 0,
    scanned: 0,
    complete: false,
    batches: 0
  };
  let afterId: string | null = null;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (options.signal?.aborted) break;

    const result: RekeyContactPointsBatchResult = await rekeyContactPointsBatch(
      sql,
      tenantId,
      rings,
      {
        afterId,
        dryRun: options.dryRun === true,
        ...(options.limit === undefined ? {} : { limit: options.limit })
      }
    );

    total.converted += result.converted;
    total.undecryptable += result.undecryptable;
    total.hashMismatch += result.hashMismatch;
    total.blockedDuplicates += result.blockedDuplicates;
    total.raced += result.raced;
    total.scanned += result.scanned;
    total.batches += 1;
    afterId = result.lastId;

    if (result.complete) {
      total.complete = true;
      break;
    }
  }

  if (
    options.dryRun !== true &&
    (total.converted > 0 ||
      total.undecryptable > 0 ||
      total.hashMismatch > 0 ||
      total.blockedDuplicates > 0)
  ) {
    log("info", "crm_leads.contact_points.rekeyed", {
      tenantId,
      moduleKey: CRM_LEADS_MODULE_KEY,
      converted: total.converted,
      undecryptable: total.undecryptable,
      hashMismatch: total.hashMismatch,
      blockedDuplicates: total.blockedDuplicates,
      raced: total.raced,
      ...(options.correlationId ? { correlationId: options.correlationId } : {})
    });
  }

  return total;
}

export type ContactPointKeyIdCounts = {
  encryption: Record<string, number>;
  hash: Record<string, number>;
};

/**
 * Live contact points per ciphertext key id and per hash key id for one tenant
 * (counts only). A value that has no recognizable key id is bucketed under
 * `"?"`. This is the evidence the retirement of a key id needs: an id may leave
 * a ring only when no row carries it (and no retained backup does).
 */
export async function countContactPointKeyIds(
  sql: Bun.SQL,
  tenantId: string
): Promise<ContactPointKeyIdCounts> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT 'encryption' AS ring,
               CASE WHEN value_encrypted ~ '^v2:[a-z0-9]{1,8}:' THEN split_part(value_encrypted, ':', 2) ELSE '?' END AS key_id,
               count(*)::int AS rows
        FROM awcms_crm_lead_contact_points
        WHERE tenant_id = ${tenantId} AND erased_at IS NULL AND value_encrypted IS NOT NULL
        GROUP BY 1, 2
        UNION ALL
        SELECT 'hash' AS ring,
               CASE WHEN value_hash ~ '^[a-z0-9]{1,8}:' THEN split_part(value_hash, ':', 1) ELSE '?' END AS key_id,
               count(*)::int AS rows
        FROM awcms_crm_lead_contact_points
        WHERE tenant_id = ${tenantId} AND erased_at IS NULL AND value_hash IS NOT NULL
        GROUP BY 1, 2
      `) as { ring: "encryption" | "hash"; key_id: string; rows: number }[];
      const counts: ContactPointKeyIdCounts = { encryption: {}, hash: {} };

      for (const row of rows) counts[row.ring][row.key_id] = row.rows;

      return counts;
    },
    { workClass: "maintenance" }
  );
}

export function mergeKeyIdCounts(
  into: Record<string, number>,
  from: Record<string, number>
): void {
  for (const [keyId, rows] of Object.entries(from)) {
    into[keyId] = (into[keyId] ?? 0) + rows;
  }
}

/** Live rows whose key id is not `activeKeyId` (a value with no recognizable key id counts as off it). */
export function rowsOffActiveKey(
  counts: Record<string, number>,
  activeKeyId: string
): number {
  return Object.entries(counts).reduce(
    (sum, [keyId, rows]) => (keyId === activeKeyId ? sum : sum + rows),
    0
  );
}

/** The counters of one tenant run, as the audit row and the run status read them. */
export type ContactPointRekeyRunCounts = {
  rekeyed: number;
  undecryptable: number;
  hashMismatch: number;
  blockedDuplicates: number;
  raced: number;
  offActiveEncryption: number;
  offActiveHash: number;
};

/**
 * Whether the whole run may exit 0. A real run is `success` ONLY when nothing is
 * left that a person must look at AND no live row remains off the active key of
 * either ring: an operator retires an old key on a green exit, so a row left on
 * it (a lost race, a batch bound that stopped a tenant, a failed tenant) must
 * never read as green. A dry run leaves rows on the old key by definition, so
 * for it only the unfinished work and the rows that need a person count.
 */
export function rekeyRunStatus(input: {
  dryRun: boolean;
  failedTenants: number;
  unfinishedTenants: number;
  auditFailures: number;
  aborted: boolean;
  totals: Pick<
    ContactPointRekeyRunCounts,
    "undecryptable" | "hashMismatch" | "blockedDuplicates" | "raced"
  >;
  offActiveEncryption: number;
  offActiveHash: number;
}): "success" | "partial" {
  const needsAPerson =
    input.totals.undecryptable > 0 ||
    input.totals.hashMismatch > 0 ||
    input.totals.blockedDuplicates > 0;

  if (
    input.failedTenants > 0 ||
    input.unfinishedTenants > 0 ||
    input.aborted ||
    needsAPerson
  ) {
    return "partial";
  }

  if (input.dryRun) return "success";

  return input.auditFailures > 0 ||
    input.totals.raced > 0 ||
    input.offActiveEncryption > 0 ||
    input.offActiveHash > 0
    ? "partial"
    : "success";
}

/**
 * The audit row of one tenant run: counts only, no person, no resource id, no
 * key id, no free text (the `sql/954` policy refuses any other shape). Written in
 * its own transaction AFTER the rewrites committed, so a failing audit insert
 * cannot undo them; the caller counts it and the run exits non-zero.
 */
export async function recordContactPointRekeyAudit(
  sql: Bun.SQL,
  tenantId: string,
  counts: ContactPointRekeyRunCounts,
  correlationId: string | undefined
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: CRM_LEADS_MODULE_KEY,
        action: "contact_points_rekey",
        resourceType: "crm_lead_contact_points",
        severity: "info",
        message: "Contact-point rekey of a tenant run.",
        attributes: { ...counts },
        correlationId
      });
    },
    { workClass: "maintenance" }
  );
}
