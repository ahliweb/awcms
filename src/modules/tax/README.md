🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Tax

Module `tax` (ADR-0127): the design, the API and the tables are described in
[`docs/awcms/tax-calculation.md`](../../../docs/awcms/tax-calculation.md). This
file holds what an operator needs to know about retention.

## Retention of tax snapshots (Issue #1447)

- A snapshot is kept at least 4018 days: 10 years counted from the end of the
  financial year, by the owner's decision of 27 December 2026 (the project's
  reading of the law, not legal advice).
- The generic purge takes rows whose `created_at` and `tax_date` are both older
  than 4020 days.
- The database (`sql/1130`) refuses a delete unless both `created_at` and
  `tax_date` are older than 4018 days.

**Known limit.** The archive stops at the oldest row that may not go yet, so a
snapshot dated far ahead also keeps every snapshot of that tenant that was
written after it, until its own tax date is old enough. Nothing is lost and the
run does not fail, so no run reports it: a snapshot whose `tax_date` is years
after its `created_at` has to be looked for. Those rows are only kept longer. With the default date window
(one day ahead) the wait is one day. A longer one needs a date set with
`tax.snapshots.backdate` or a wider `TAX_TAXDATE_FORWARD_DAYS`.
