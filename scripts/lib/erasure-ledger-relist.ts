/**
 * The one write `bun run erasures:replay` makes over the owner connection
 * (ADR-0202, Issue #2404): `awcms_app` can only read the ledger, and the
 * triggers give a repeated erasure the time of the replay.
 */
import type { ErasureEntry } from "../../src/lib/retention/erasure-list";

/**
 * Puts the entry back with its own id and time, unless it is there already.
 * `ownerSql` is the owner of the database. Answers `false` when it could not.
 */
export async function relist(
  ownerSql: Bun.SQL,
  entry: ErasureEntry
): Promise<boolean> {
  try {
    await ownerSql.begin(async (tx) => {
      await tx`
        SELECT set_config('app.current_tenant_id', ${entry.tenantId}, true)
      `;
      await tx`
        INSERT INTO awcms_executed_erasures
          (tenant_id, kind, target_id, scope, subject_tenant_user_id,
           recipient_hashes, executed_at)
        SELECT ${entry.tenantId}::uuid, ${entry.kind}, ${entry.id}::uuid,
               ${entry.scope}, ${entry.subjectTenantUserId}::uuid,
               ${entry.recipientHashes}, ${entry.executedAt}::timestamptz
        WHERE NOT EXISTS (
          SELECT 1 FROM awcms_executed_erasures
          WHERE tenant_id = ${entry.tenantId}::uuid
            AND kind = 'whatsapp_recipient' AND target_id IS NULL
            AND ${entry.id}::uuid IS NULL
            AND recipient_hashes = ${entry.recipientHashes}
            AND executed_at = ${entry.executedAt}::timestamptz
        )
        ON CONFLICT DO NOTHING
      `;
    });
  } catch (error) {
    // The erasure is committed already, so this entry is counted as unlisted
    // and the run goes on. Only the code is printed: a message can hold values.
    const code = (error as { errno?: unknown }).errno;

    console.log(
      `ledger write-back failed${typeof code === "string" ? ` (SQLSTATE ${code})` : ""}`
    );
    return false;
  }

  return true;
}
