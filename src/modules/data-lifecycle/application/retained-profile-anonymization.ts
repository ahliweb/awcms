/**
 * The autonomous 90-day anonymisation of a profile or an identifier that no
 * account owns — Issue #1843, epic #1397 (owner decision of 7 December 2026,
 * option "Sub-isu: anonimisasi otonom"; ADR-0184 §Owner decisions 2 and ADR-0185).
 *
 * ## Why this one runs without a checker
 *
 * The account class of ADR-0184 is proposed and a human checker decides it,
 * because it erases a PERSON through the ADR-0094 executor. This class is
 * different and the owner decided it differently: the soft delete of a profile or
 * an identifier is already a permissioned, audited human act, and 90 days later
 * the names and identifier values of the soft-deleted record are overwritten with
 * the erasure sentinel. What bounds the autonomy is the database, not this file:
 * `sql/940` makes the function the only writer, gives its owner role UPDATE on
 * exactly the overwritten columns (never `deleted_at`), and floors it with
 * RESTRICTIVE policies on the 90 days and on the values it may write.
 *
 * "Due" is one SQL function (`awcms_retained_profile_eligible`), read by the
 * job, its dry run and the anonymiser itself, so the three cannot disagree.
 */

import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";

/** Documentation constant: the interval itself lives in sql/940, the only place it is applied. */
export const RETAINED_PROFILE_ANONYMIZATION_AFTER_DAYS = 90;

export type RetainedProfileAnonymizationCounts = {
  profiles: number;
  identifiers: number;
};

/** One pass for one tenant: anonymises up to `limit` due profiles and `limit` due identifiers. */
export async function anonymizeRetainedProfiles(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<RetainedProfileAnonymizationCounts> {
  // Issue #1938: the legal-hold check lives inside `awcms_anonymize_retained_profiles`
  // (sql/940). Take the tenant's SHARED retention lock first so a hold created
  // while this pass runs waits for it (`createLegalHold` takes the EXCLUSIVE
  // form) and every later pass sees the hold.
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT profiles_anonymized, identifiers_anonymized
    FROM awcms_anonymize_retained_profiles(${tenantId}, ${limit})
  `) as { profiles_anonymized: number; identifiers_anonymized: number }[];

  return {
    profiles: Number(rows[0]?.profiles_anonymized ?? 0),
    identifiers: Number(rows[0]?.identifiers_anonymized ?? 0)
  };
}

/** Read-only, for the dry run: how many rows a pass would reach (bounded by `limit` per kind). */
export async function countDueRetainedProfiles(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<RetainedProfileAnonymizationCounts> {
  const rows = (await tx`
    SELECT kind, count(*)::int AS n
    FROM awcms_retained_profile_eligible(${tenantId}, ${limit})
    GROUP BY kind
  `) as { kind: string; n: number }[];

  return {
    profiles: Number(rows.find((row) => row.kind === "profile")?.n ?? 0),
    identifiers: Number(rows.find((row) => row.kind === "identifier")?.n ?? 0)
  };
}
