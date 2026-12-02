/**
 * The management of the test-send allowlist (Issue #1627, follow-up of #1521).
 * Everything runs inside the caller's tenant transaction on `tx`, one statement
 * at a time. The table holds a HASH and a masked form of an address, never the
 * address (`sql/468`); nothing here returns, stores or logs the raw address
 * beyond the single normalisation step.
 */
import {
  hashIdentifierValue,
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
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

export type CreateEmailTestRecipientResult =
  | { outcome: "created"; entry: EmailTestRecipientEntry }
  | { outcome: "already_listed" }
  | { outcome: "limit_reached" };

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
  const hash = hashIdentifierValue(normalized);
  const masked = maskIdentifierValue(normalized, "email");

  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`email_test_recipients:${tenantId}`}, 0))
  `;

  const existing = (await tx`
    SELECT recipient_hash
    FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId}
    LIMIT ${EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT + 1}
  `) as { recipient_hash: string }[];

  if (existing.some((row) => row.recipient_hash === hash)) {
    return { outcome: "already_listed" };
  }

  if (existing.length >= EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_email_test_recipients
      (tenant_id, recipient_hash, recipient_masked, created_by)
    VALUES (${tenantId}, ${hash}, ${masked}, ${actorTenantUserId})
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
  const rows = (await tx`
    DELETE FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING id, recipient_masked
  `) as { id: string; recipient_masked: string }[];

  return rows[0]
    ? { id: rows[0].id, recipientMasked: rows[0].recipient_masked }
    : null;
}
