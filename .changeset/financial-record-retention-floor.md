---
"awcms": minor
---

fix(data-lifecycle, tax): financial records are kept at least 4018 days (#1447)

By the owner's decision of 27 December 2026, a financial record is kept 10 years counted from the end of the financial year of its row, which is up to 4018 days.

**Tax snapshots are purged later from now on, so the table and its archive grow for longer.** The minimum of `tax.snapshots` rises from 1826 days to 4018, the default from 2555 to 4020 and the maximum from 3650 to 4383, and migration `1130` raises the database floor: a snapshot cannot be deleted unless both `created_at` and `tax_date` are older than 4018 days. Code deployed before the migration already takes 4020 as its cutoff; older code run after it has its delete refused by the database and records a failed run.

The `financial_tax` descriptors of `hr_workforce`, `inventory` and `procurement` take 4018 days as minimum, default and maximum, except the employment and employment-terms records, whose period starts at the end of the employment and which therefore have no 4018-day ceiling. The registry now refuses a `financial_tax` descriptor of any module with a minimum or default below 4018 days. Nothing purges those tables; the number changes their dry-run counts and what the lifecycle screen shows, and binds a future purge. Retention windows are not stored per tenant, so there is no stored value to migrate; a shorter `retentionDaysOverride` of a dry run is raised to the floor. Booking and the attendance location verdicts (30, 90 and 180 days) are unchanged.
