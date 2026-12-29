/**
 * Which tables may hold a LIVE reference to a profile, and so keep it from being
 * anonymised by the autonomous 90-day job — Issue #1843, ADR-0188 (fail-closed
 * boundary set by the orchestrator, 2026-12-08 review).
 *
 * The owner's decision is autonomy for a soft-deleted profile no account owns.
 * A soft-deleted party that a supplier, an employment, a WhatsApp message or an
 * entity link still points at is not "no account owns it, nobody uses it": its
 * name is shown, joined or printed by that other record. Anonymising it would
 * silently rewrite the supplier's or the employee's displayed identity (and
 * payroll or tax records carry their own statutory retention, which this job
 * does not cover). So such a profile is NOT due until the referrer is gone.
 *
 * This list is the ONE place that says which tables count and how a row of each
 * is "live". `sql/940` (`awcms_retained_profile_eligible` and the RESTRICTIVE
 * UPDATE floors) spell the same predicates out, and
 * `tests/integration/retained-profile-anonymization.integration.test.ts`
 * (1) derives the foreign keys to `awcms_profiles` from the catalogue and fails
 * when one is neither listed here nor reasoned away below, so a new table
 * pointing at a profile cannot appear without a decision, and (2) checks that
 * each listed table is named by the function body and by the floors.
 */
export type ProfileReferrer = {
  table: string;
  /** The column that holds the profile id (the tenant column is always `tenant_id`). */
  column: string;
  /**
   * `any` — every row counts. `not_soft_deleted` — a row with `deleted_at` set
   * is retired and no longer keeps the profile.
   */
  live: "any" | "not_soft_deleted";
};

export const PROFILE_REFERRERS: readonly ProfileReferrer[] = [
  { table: "awcms_identities", column: "profile_id", live: "any" },
  {
    table: "awcms_procurement_suppliers",
    column: "profile_id",
    live: "not_soft_deleted"
  },
  {
    table: "awcms_hr_employments",
    column: "profile_id",
    live: "not_soft_deleted"
  },
  { table: "awcms_whatsapp_messages", column: "profile_id", live: "any" },
  { table: "awcms_profile_entity_links", column: "profile_id", live: "any" }
];

/** Foreign keys to `awcms_profiles` that deliberately do NOT keep a profile, each with its reason. */
export const PROFILE_REFERRER_EXEMPTIONS: readonly {
  table: string;
  reason: string;
}[] = [
  {
    table: "awcms_profile_identifiers",
    reason:
      "The identifiers of a profile are anonymised WITH it by the same function (they follow a due profile); they are the other half of the job, not a referrer that holds it."
  },
  {
    table: "awcms_profiles",
    reason:
      "`merged_into_profile_id`: the self-reference of a merge. Nothing in the repo writes it today, and the owner role cannot see a live profile (the SELECT floor), so a predicate over it could not be evaluated safely; a merge feature must add its own decision here before it ships."
  },
  {
    table: "awcms_processing_restrictions",
    reason:
      "Only the deletion of location verdicts waits for a restriction today. This job is one of the 'other purges' that do not ask yet (ADR-0203 section 2, #2463). The row is not a referrer that keeps the profile. Its free-text note and reasons may contain anything, including a name, and this job leaves them as written."
  }
];
