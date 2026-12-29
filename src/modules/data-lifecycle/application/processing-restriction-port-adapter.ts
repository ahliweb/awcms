/**
 * The answer to `_shared/ports/processing-restriction-port.ts` (Issue #2403,
 * ADR-0203 section 3), and the lock that keeps the answer true.
 *
 * A person is locked with an advisory lock in two forms. A module that asks
 * holds the shared form until its transaction ends. Applying a restriction takes
 * the exclusive form, so it waits for work under way, and work that starts later
 * waits for it and then sees the restriction. The lock is its own statement: the
 * read after it takes a fresh snapshot (READ COMMITTED).
 */
import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";

function personLockName(tenantId: string, profileId: string): string {
  return `processing_restriction:${tenantId}:${profileId}`.toLowerCase();
}

/** Waits for every transaction that asked about this person to end. */
export async function lockPersonExclusive(
  tx: Bun.SQL,
  tenantId: string,
  profileId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${personLockName(tenantId, profileId)}, 0))
  `;
}

export const processingRestrictionPortAdapter: ProcessingRestrictionPort = {
  async restrictedProfiles(tx, tenantId, profileIds, processing) {
    const ids = [...new Set(profileIds)].sort();

    if (ids.length === 0) return new Map();

    // Row level security would answer "nobody" for another tenant.
    const [context] = (await tx`
      SELECT current_setting('app.current_tenant_id', true) AS tenant_id
    `) as { tenant_id: string | null }[];

    if (context?.tenant_id?.toLowerCase() !== tenantId.toLowerCase()) {
      throw new Error(
        "a restriction is asked only for the tenant of the transaction"
      );
    }

    // One order for everybody, so two callers cannot wait for each other.
    for (const id of ids) {
      await tx`
        SELECT pg_advisory_xact_lock_shared(
          hashtextextended(${personLockName(tenantId, id)}, 0))
      `;
    }

    const rows = (await tx`
      SELECT profile_id, id FROM awcms_processing_restrictions
      WHERE tenant_id = ${tenantId}
        AND profile_id = ANY(${tx.array(ids, "uuid")})
        AND status = 'applied'
        AND NOT jsonb_exists(continues, ${processing})
    `) as { profile_id: string; id: string }[];

    return new Map(rows.map((row) => [row.profile_id, row.id]));
  }
};
