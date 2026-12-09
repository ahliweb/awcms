/**
 * The retention windows of `awcms_comments_reports` (Issue #1933, owner decision
 * of 9 December 2026, class "Telemetri"). Both run from the moment a report was
 * RESOLVED (`resolved_at`, status `reviewed` or `dismissed`); a report that is
 * still `open` never ages.
 *
 * They are the owner's numbers, not settings: `sql/985` enforces the same two
 * in the database (the worker's UPDATE guard refuses a report resolved for less
 * than 90 days, its DELETE floor a report resolved for less than 395), so
 * lowering either here without a migration only makes the sweep fail loudly. The
 * 395 is "13 months" as `sql/610` reads it for visitor sessions.
 */
export const REPORT_ANONYMIZE_AFTER_DAYS = 90;
export const REPORT_DELETE_AFTER_DAYS = 395;
