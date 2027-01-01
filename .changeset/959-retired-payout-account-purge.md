---
"awcms": minor
---

A retired payout account that never paid anybody is now deleted 180 days after it
was retired (#959), by the new job `hr-payroll:payout-accounts:purge`
(`sql/1600`). An account that paid, or might have, is kept; a legal hold or a
processing restriction keeps any account. The crontab line ships commented out:
run `--dry-run` per tenant before enabling it. The migration creates the `NOLOGIN` role `awcms_payroll_retention` (ADR-0175
amendment), so it needs a migration role that may create roles. Payroll stays switched off: the job asks the DPIA addendum gate first and does
nothing while no approved addendum is recorded. The four `HR_PAYROLL_DPIA_*`
variables now reach job containers, so regenerate the installed `ops` files.
