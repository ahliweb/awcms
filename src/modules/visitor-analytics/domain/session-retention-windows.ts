/**
 * The two retention windows of an `awcms_visitor_sessions` row (Issue #1686,
 * owner decision K19 of 6 December 2026, class "Telemetri": anonymise the hashes
 * and the address after 90 days, delete after 13 months, keep the rollups).
 *
 * Pure. The numbers live HERE once, and three things must agree with them:
 *
 *   - the `visitor_analytics.visitor_sessions` `dataLifecycle` descriptor in
 *     `module.ts` (`retentionMinDays`, `defaultRetentionDays`,
 *     `retentionMaxDays`), which the registry gate validates;
 *   - `application/retention-purge.ts`, which applies the windows;
 *   - `sql/610`, whose worker guard trigger and RESTRICTIVE DELETE policy
 *     hard-code 90 and 395 days and bind `awcms_worker` whatever this file says.
 *
 * `tests/visitor-analytics-session-retention.test.ts` reads the descriptor and
 * the migration text against these constants, so the three cannot drift
 * silently.
 *
 * Why a clamp and not a refusal: an operator who sets
 * `VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS=30` is asking for MORE
 * privacy than the owner decided, but the database floor would refuse the
 * worker's UPDATE with a constraint error every pass. Holding the value to the
 * floor here turns that into the stated behaviour (90 days) rather than a job
 * that fails every night.
 */
export const SESSION_ANONYMIZE_MIN_DAYS = 90;
/** 13 months, in days. The owner's number, and the worker's DELETE floor. */
export const SESSION_RETENTION_MIN_DAYS = 395;
export const SESSION_RETENTION_MAX_DAYS = 730;

/** `visitor_key_hash` is NOT NULL, so an anonymised row carries this prefix plus a per-row uuid instead of a NULL. Real values are `sha256:<hex>` and can never start with it. */
export const ANONYMIZED_VISITOR_KEY_PREFIX = "anonymized:";

export type SessionRetentionWindows = {
  anonymizeAfterDays: number;
  deleteAfterDays: number;
};

/** NaN or an infinity (a caller that bypassed the env resolver) falls to the floor, never through it. */
function wholeDays(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function resolveSessionRetentionWindows(config: {
  sessionAnonymizeAfterDays: number;
  sessionRetentionDays: number;
}): SessionRetentionWindows {
  const deleteAfterDays = Math.min(
    SESSION_RETENTION_MAX_DAYS,
    Math.max(
      SESSION_RETENTION_MIN_DAYS,
      wholeDays(config.sessionRetentionDays, SESSION_RETENTION_MIN_DAYS)
    )
  );
  // A row must be anonymised before it is deleted, never after: the anonymise
  // window can be lengthened up to the delete window, not past it.
  const anonymizeAfterDays = Math.min(
    deleteAfterDays,
    Math.max(
      SESSION_ANONYMIZE_MIN_DAYS,
      wholeDays(config.sessionAnonymizeAfterDays, SESSION_ANONYMIZE_MIN_DAYS)
    )
  );

  return { anonymizeAfterDays, deleteAfterDays };
}
