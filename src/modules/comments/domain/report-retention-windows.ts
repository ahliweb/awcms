/**
 * The retention windows of `awcms_comments_reports` (Issue #1933, owner
 * decisions of 9 and 10 December 2026, class "Telemetri"):
 *
 *   - `REPORT_ANONYMIZE_AFTER_DAYS`: counted from the day the report was CREATED
 *     (`created_at`), in ANY status (an `open` report included), the reporter
 *     address hash is replaced and the free text emptied;
 *   - `REPORT_DELETE_AFTER_DAYS`: counted from the day the report was RESOLVED
 *     (`resolved_at`, status `reviewed` or `dismissed`), the row is deleted. An
 *     `open` report is never deleted.
 *
 * They are the owner's numbers, not settings: `sql/985` enforces the same two
 * in the database (the worker's UPDATE guard refuses a report created less than
 * 90 days ago, its DELETE floor a report resolved less than 395 days ago), so
 * lowering either here without a migration only makes the sweep fail loudly. The
 * 395 is "13 months" as `sql/610` reads it for visitor sessions.
 */
export const REPORT_ANONYMIZE_AFTER_DAYS = 90;
export const REPORT_DELETE_AFTER_DAYS = 395;
