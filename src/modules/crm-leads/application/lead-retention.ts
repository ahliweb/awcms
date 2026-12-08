/**
 * The autonomous retention sweep of leads — Issue #1682, ADR-0189, ADR-0153 O4
 * (owner decisions of 6 and 8 December 2026).
 *
 *   unconverted lead, no stage change for 12 months    -> anonymised
 *   lost / disqualified lead, 6 months after it closed -> anonymised
 *   converted lead, 90 days after it converted         -> its free text erased
 *                                                         (the lead is never
 *                                                         anonymised or deleted)
 *
 * A tenant may SHORTEN a window (`awcms_crm_leads_settings.retention_*`, CHECKed)
 * and never lengthen it. There is no checker: what bounds the sweep is the
 * database, not this file. `sql/981` makes the two functions below the only
 * writers, owned by a role whose privileges are column-scoped and whose
 * RESTRICTIVE policies allow it to reach only the rows of a lead past its
 * window, to write only the erasure values, and never to touch a converted
 * lead's own row; a legal hold on the tenant or on a `crm_leads.*` descriptor
 * pauses it.
 *
 * "Due" is one SQL function (`awcms_crm_lead_retention_due`), read by the job,
 * its dry run and the sweep itself, so the three cannot disagree.
 */

/** Documentation constants: the intervals live in sql/981, the only place they are applied. */
export const LEAD_RETENTION_PLATFORM_LIMITS = {
  unconvertedMonths: 12,
  closedMonths: 6,
  convertedTextDays: 90
} as const;

export type LeadRetentionCounts = {
  leadsAnonymized: number;
  convertedTextsErased: number;
};

/** One pass for one tenant: at most `limit` leads of each kind. */
export async function sweepLeadRetention(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<LeadRetentionCounts> {
  const rows = (await tx`
    SELECT leads_anonymized, converted_texts_erased
    FROM awcms_crm_lead_retention_sweep(${tenantId}, ${limit})
  `) as { leads_anonymized: number; converted_texts_erased: number }[];

  return {
    leadsAnonymized: Number(rows[0]?.leads_anonymized ?? 0),
    convertedTextsErased: Number(rows[0]?.converted_texts_erased ?? 0)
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

  return {
    leadsAnonymized: Number(
      rows.find((row) => row.action === "anonymize")?.n ?? 0
    ),
    convertedTextsErased: Number(
      rows.find((row) => row.action === "erase_text")?.n ?? 0
    )
  };
}
