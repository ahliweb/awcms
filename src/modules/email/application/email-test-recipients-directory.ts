/**
 * The management of the test-send allowlist (Issue #1627, follow-up of #1521).
 * Everything runs inside the caller's tenant transaction on `tx`, one statement
 * at a time. The table holds a HASH and a masked form of an address, never the
 * address (`sql/468`); nothing here returns, stores or logs the raw address
 * beyond the single normalisation step.
 *
 * The hash is KEYED (Issue #1663, ADR-0179): `keyId:hex` under
 * `EMAIL_RECIPIENT_HASH_KEYS`, the caller hands in the hashes it computed
 * ({@link EmailRecipientHashes}). A row written before #1663 holds the unkeyed
 * value, and a row written under an older ring key holds that key's; both still
 * match, and are rewritten under the active key when they are touched
 * ({@link upgradeTestRecipientHash}), so an old key can be retired as soon as
 * its rows are touched (audit F-5 of #1775). The request role holds no
 * UPDATE on the table (sql/490), so the upgrade is a DELETE and an INSERT of the
 * same row (same id, masked form, author and creation time) in one transaction.
 */
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  emailRecipientHashesFor,
  type EmailRecipientHashes
} from "../domain/email-recipient-hash";
import { EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT } from "../domain/email-test-recipients";

export type EmailTestRecipientEntry = {
  id: string;
  recipientMasked: string;
  createdAt: string;
  createdBy: string | null;
};

type Row = {
  id: string;
  recipient_masked: string;
  created_at: Date | string;
  created_by: string | null;
};

const toEntry = (row: Row): EmailTestRecipientEntry => ({
  id: row.id,
  recipientMasked: row.recipient_masked,
  createdAt:
    row.created_at instanceof Date
      ? row.created_at.toISOString()
      : new Date(row.created_at).toISOString(),
  createdBy: row.created_by
});

/** Bounded by design: `createEmailTestRecipient` refuses past the per-tenant limit. */
export async function listEmailTestRecipients(
  tx: Bun.SQL,
  tenantId: string
): Promise<EmailTestRecipientEntry[]> {
  const rows = (await tx`
    SELECT id, recipient_masked, created_at, created_by
    FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at DESC, id
    LIMIT ${EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT + 1}
  `) as Row[];

  return rows.slice(0, EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT).map(toEntry);
}

type StoredRow = Row & { recipient_hash: string };

/**
 * The per-tenant lock that serialises every WRITE to the allow-list: add,
 * remove and the upgrade-on-touch (which is a DELETE and an INSERT of the same
 * row). Held to the end of the transaction and re-entrant in it, so a caller
 * that already holds it (the add) takes it again at no cost. Without it a
 * remove could run while an upgrade has the row deleted and not yet reinserted,
 * find nothing, answer 404, and leave the row behind (Issue #1663 audit, F-2).
 *
 * Always taken BEFORE `email_test_send:<tenant>` (the test-send rate lock),
 * never after, so the two cannot deadlock.
 */
export async function lockEmailTestRecipients(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`email_test_recipients:${tenantId}`}, 0))
  `;
}

/**
 * Rewrites a row that is NOT on the active key (it carries the unkeyed hash or
 * an older ring key's) under the ACTIVE key, keeping its id, masked form, author
 * and creation time. Takes the per-tenant
 * allow-list lock first ({@link lockEmailTestRecipients}), so a remove cannot
 * interleave with the DELETE and INSERT. Safe to race: the DELETE names the
 * exact stored value, so a second caller deletes nothing and inserts nothing;
 * and the INSERT is `ON CONFLICT DO NOTHING`, so a keyed row that already exists
 * is never duplicated. Returns whether this call rewrote.
 */
export async function upgradeTestRecipientHash(
  tx: Bun.SQL,
  tenantId: string,
  rowId: string,
  storedHash: string,
  hashes: EmailRecipientHashes
): Promise<boolean> {
  // Already on the active key: nothing to rewrite. Anything else that matched a
  // candidate is rewritten, whichever old form it is.
  if (storedHash === hashes.primary) return false;

  await lockEmailTestRecipients(tx, tenantId);

  const removed = (await tx`
    DELETE FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId} AND id = ${rowId}
      AND recipient_hash = ${storedHash}
    RETURNING id, recipient_masked, created_by, created_at
  `) as Row[];
  const old = removed[0];

  if (!old) return false;

  await tx`
    INSERT INTO awcms_email_test_recipients
      (id, tenant_id, recipient_hash, recipient_masked, created_by, created_at)
    VALUES (${old.id}, ${tenantId}, ${hashes.primary}, ${old.recipient_masked},
            ${old.created_by}, ${old.created_at})
    ON CONFLICT (tenant_id, recipient_hash) DO NOTHING
  `;

  return true;
}

export type CreateEmailTestRecipientResult =
  | { outcome: "created"; entry: EmailTestRecipientEntry }
  | { outcome: "already_listed" }
  | { outcome: "limit_reached" }
  | { outcome: "ring_unavailable" };

/**
 * The per-tenant advisory lock is held to the end of the transaction, so two
 * parallel adds cannot both read "one slot left" and both insert.
 */
export async function createEmailTestRecipient(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  rawRecipient: string
): Promise<CreateEmailTestRecipientResult> {
  const normalized = normalizeIdentifierValue("email", rawRecipient);
  const hashes = emailRecipientHashesFor(tenantId, normalized);

  // Fail closed: no usable ring means no hash to write, and an unkeyed value is
  // never written for a new row (ADR-0179 section 4.5).
  if (hashes === null) return { outcome: "ring_unavailable" };

  const masked = maskIdentifierValue(normalized, "email");

  await lockEmailTestRecipients(tx, tenantId);

  const existing = (await tx`
    SELECT id, recipient_hash, recipient_masked, created_at, created_by
    FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId}
    LIMIT ${EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT + 1}
  `) as StoredRow[];
  const listed = existing.find((row) =>
    hashes.all.includes(row.recipient_hash)
  );

  if (listed) {
    // Touched with the raw address in hand: this is where a legacy row is upgraded.
    await upgradeTestRecipientHash(
      tx,
      tenantId,
      listed.id,
      listed.recipient_hash,
      hashes
    );

    return { outcome: "already_listed" };
  }

  if (existing.length >= EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_email_test_recipients
      (tenant_id, recipient_hash, recipient_masked, created_by)
    VALUES (${tenantId}, ${hashes.primary}, ${masked}, ${actorTenantUserId})
    ON CONFLICT (tenant_id, recipient_hash) DO NOTHING
    RETURNING id, recipient_masked, created_at, created_by
  `) as Row[];

  return rows[0]
    ? { outcome: "created", entry: toEntry(rows[0]) }
    : { outcome: "already_listed" };
}

/** `null` when no such row exists in this tenant (unknown and another tenant's are one answer). */
export async function removeEmailTestRecipient(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<{ id: string; recipientMasked: string } | null> {
  await lockEmailTestRecipients(tx, tenantId);

  const rows = (await tx`
    DELETE FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING id, recipient_masked
  `) as { id: string; recipient_masked: string }[];

  return rows[0]
    ? { id: rows[0].id, recipientMasked: rows[0].recipient_masked }
    : null;
}
