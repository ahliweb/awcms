/**
 * Every table that holds a row about a LEAD, and what the autonomous retention
 * sweep does to it — Issue #1682, ADR-0189.
 *
 * The sweep (`sql/981`) erases a lead's personal data table by table. A table
 * that gains a foreign key to `awcms_crm_leads` without a decision here would be
 * silently LEFT BEHIND by every sweep: the lead would read "anonymised" while the
 * new table still held the person. So the catalogue is the ONE place that says,
 * per table, `erased` (the sweep overwrites it, and the migration's floor allows
 * exactly that), `kept` (a non-personal funnel fact or a staff stamp, with the
 * reason) or `self` (the lead table itself), and
 * `scripts/security-readiness.ts` (`checkCrmLeadRetainerPrivileges`) derives the
 * foreign keys to `awcms_crm_leads` from the catalogue of the live database and
 * fails when one is not listed here.
 */
export type LeadRetentionDisposition =
  "self" | "erased" | "text_erased" | "kept";

export type LeadReferrer = {
  table: string;
  disposition: LeadRetentionDisposition;
  /** What the sweep does, or why it deliberately does nothing. */
  note: string;
};

export const LEAD_REFERRERS: readonly LeadReferrer[] = [
  {
    table: "awcms_crm_leads",
    disposition: "self",
    note: "`merged_into_lead_id`: the self-reference of a merge. An anonymised lead has it cleared; a MERGED lead (status `merged`) is outside the sweep and keeps its pointer."
  },
  {
    table: "awcms_crm_lead_contact_points",
    disposition: "erased",
    note: "Ciphertext, keyed hash and masked form erased with the anonymisation of an unconverted lead."
  },
  {
    table: "awcms_contact_link_evidence",
    disposition: "erased",
    note: "The link is revoked and the contact reference erased with the anonymisation; the row stays as proof that a link existed."
  },
  {
    table: "awcms_crm_lead_transitions",
    disposition: "text_erased",
    note: "The free-text reason is erased (for an anonymised AND a converted lead); the stage facts stay, so a reported funnel does not change."
  },
  {
    table: "awcms_crm_lead_conversions",
    disposition: "text_erased",
    note: "The free-text note is erased (anonymised and converted leads); the conversion facts stay."
  },
  {
    table: "awcms_crm_lead_merges",
    disposition: "text_erased",
    note: "The free-text note is erased when either lead of the merge is due; the non-personal snapshot stays."
  },
  {
    table: "awcms_crm_lead_notes",
    disposition: "text_erased",
    note: "The text is erased and the row kept as a tombstone: reason `lead_anonymized` for an anonymised lead, `retention_sweep` for a converted one."
  },
  {
    table: "awcms_crm_lead_extensions",
    disposition: "erased",
    note: "Every typed value is cleared with the anonymisation of an unconverted lead. A converted lead keeps its typed values (numbers, dates, flags and enum codes are facts, not free text)."
  },
  {
    table: "awcms_crm_lead_milestones",
    disposition: "erased",
    note: "The evidence reference is erased with the anonymisation (the sql/821 guard allows that change only for an anonymised lead); the milestone row stays."
  },
  {
    table: "awcms_crm_lead_source_touches",
    disposition: "kept",
    note: "Non-personal source attribution (kind, opaque account and campaign references, bounded UTM codes, the stated legal basis), append-only by trigger."
  },
  {
    table: "awcms_crm_lead_assignments",
    disposition: "kept",
    note: "Staff stamps only (who owned the lead), append-only by trigger. They name staff, not the prospect."
  }
];
