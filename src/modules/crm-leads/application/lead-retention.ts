/**
 * The autonomous retention sweep of leads — Issue #1682, ADR-0189, ADR-0153 O4
 * (owner decisions of 6 and 8 December 2026).
 *
 *   unconverted lead, no stage change for 12 months    -> anonymised
 *   lost / disqualified lead, 6 months after it closed -> anonymised
 *   converted lead, 90 days after it converted         -> its free text erased
 *                                                         (the lead is never
 *                                                         anonymised or deleted)
 *   converted lead, N months after the relationship    -> its name and contact
 *   was REPORTED as ended (Issue #2338, off until the     points erased (it stays
 *   tenant sets N)                                        open and converted)
 *
 * A tenant may SHORTEN a window (`awcms_crm_leads_settings.retention_*`, CHECKed)
 * and never lengthen it; the last one has no platform limit. There is no checker: what bounds the sweep is the
 * database, not this file. `sql/981` makes the two functions below the only
 * writers, owned by a role whose privileges are column-scoped and whose
 * RESTRICTIVE policies allow it to reach only the rows of a lead past its
 * window, to write only the erasure values, and to touch a converted lead's own
 * row only for its due name (`sql/1008`); a legal hold on the tenant or on a `crm_leads.*` descriptor
 * pauses it.
 *
 * "Due" is one SQL function (`awcms_crm_lead_retention_due`), read by the job,
 * its dry run and the sweep itself, so the three cannot disagree.
 */

import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";

/** Documentation constants: the intervals live in sql/981 and sql/1008, the only place they are applied. */
export const LEAD_RETENTION_PLATFORM_LIMITS = {
  unconvertedMonths: 12,
  closedMonths: 6,
  convertedTextDays: 90
} as const;

export type LeadRetentionCounts = {
  /** Every lead anonymised, the merged ones included. */
  leadsAnonymized: number;
  convertedTextsErased: number;
  /** Of `leadsAnonymized`, the leads that were MERGED away (their undo window closed). */
  mergedAnonymized: number;
  /** Converted leads whose name and contact points were erased (Issue #2338). */
  convertedIdentitiesErased: number;
};

/** One pass for one tenant: at most `limit` leads of each kind. */
export async function sweepLeadRetention(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<LeadRetentionCounts> {
  // Issue #1938: the legal-hold check lives inside `awcms_crm_lead_retention_sweep`
  // (sql/981), in the same statement as the writes, but a statement is one
  // READ COMMITTED snapshot: a hold that commits while it runs is invisible to
  // it. The tenant's SHARED retention lock makes `createLegalHold` (EXCLUSIVE
  // form) wait for this transaction instead, and the lock is a separate
  // statement ahead of this one, so the snapshot below is taken after it.
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT leads_anonymized, converted_texts_erased, merged_anonymized,
           converted_identities_erased
    FROM awcms_crm_lead_retention_sweep(${tenantId}, ${limit})
  `) as {
    leads_anonymized: number;
    converted_texts_erased: number;
    merged_anonymized: number;
    converted_identities_erased: number;
  }[];

  return {
    leadsAnonymized: Number(rows[0]?.leads_anonymized ?? 0),
    convertedTextsErased: Number(rows[0]?.converted_texts_erased ?? 0),
    mergedAnonymized: Number(rows[0]?.merged_anonymized ?? 0),
    convertedIdentitiesErased: Number(rows[0]?.converted_identities_erased ?? 0)
  };
}

/** Read-only, for the dry run: how many leads a pass would reach (bounded by `limit` per kind). */
export async function countDueLeadRetention(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<LeadRetentionCounts> {
  const rows = (await tx`
    SELECT action, count(*)::int AS n
    FROM awcms_crm_lead_retention_due(${tenantId}, ${limit})
    GROUP BY action
  `) as { action: string; n: number }[];

  const plain = Number(rows.find((row) => row.action === "anonymize")?.n ?? 0);
  const merged = Number(
    rows.find((row) => row.action === "anonymize_merged")?.n ?? 0
  );

  return {
    leadsAnonymized: plain + merged,
    convertedTextsErased: Number(
      rows.find((row) => row.action === "erase_text")?.n ?? 0
    ),
    mergedAnonymized: merged,
    convertedIdentitiesErased: Number(
      rows.find((row) => row.action === "erase_identity")?.n ?? 0
    )
  };
}

/** Read-only, whether a legal hold is pausing the tenant's retention (so a dry run that counts 0 can say why). */
export async function isLeadRetentionHeld(
  tx: Bun.SQL,
  tenantId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT awcms_crm_lead_retention_held(${tenantId}) AS held
  `) as { held: boolean }[];

  return rows[0]?.held === true;
}
