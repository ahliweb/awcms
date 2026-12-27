🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Tax

Module `tax` (ADR-0127): the design, the API and the tables are described in
[`docs/awcms/tax-calculation.md`](../../../docs/awcms/tax-calculation.md). This
file holds what an operator needs to know about retention.

## Retention of tax snapshots (Issue #1447)

- A snapshot is kept at least 4018 days: 10 years counted from the end of the
  financial year, by the owner's decision of 27 December 2026 (the project's
  reading of the law, not legal advice).
- The generic purge takes rows older than 4020 days by `created_at`.
- The database (`sql/1130`) refuses a delete unless both `created_at` and
  `tax_date` are older than 4018 days.

**Known limit (follow-up under #1447).** The purge does not filter on `tax_date`.
A snapshot dated far ahead of the day it was written is selected once its
`created_at` is old enough, the database refuses it, and the whole batch of that
tenant rolls back on every run. The run is recorded as failed, so it is visible,
and nothing is deleted. With the default date window (one day ahead) this cannot
happen; it needs a date set with `tax.snapshots.backdate` or a wider
`TAX_TAXDATE_FORWARD_DAYS`, and the first such row can block no earlier than 2037.
