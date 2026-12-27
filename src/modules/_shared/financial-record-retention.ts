/**
 * The retention window of a financial record, in days from the row itself
 * (Issue #1447; owner decision of 27 December 2026, on the project's own reading
 * of the law, not legal advice).
 *
 * The period is 10 years counted from the END of the financial year of the row.
 * A row of the first day of a financial year therefore has to stay for 11 years,
 * which is 4,018 days with three leap days. A row written later in that year is
 * kept somewhat longer than the period asks; a descriptor has no notion of a
 * financial year, so one window has to cover the earliest row.
 *
 * It assumes a financial year of at most 12 months. It does NOT express a period
 * that starts at another event, such as the end of an employment: a purge of
 * such a record has to compute that itself and may only be later than this.
 *
 * Zero imports: module descriptors read it.
 */
export const FINANCIAL_RECORD_RETENTION_DAYS = 4018;

/** Minimum, default and maximum alike: nothing may shorten the period. */
export const FINANCIAL_RECORD_WINDOW = {
  retentionMinDays: FINANCIAL_RECORD_RETENTION_DAYS,
  retentionMaxDays: FINANCIAL_RECORD_RETENTION_DAYS,
  defaultRetentionDays: FINANCIAL_RECORD_RETENTION_DAYS
} as const;
