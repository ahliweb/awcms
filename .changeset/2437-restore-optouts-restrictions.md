---
"awcms": minor
---

After a restore, `erasures:replay` now also repeats newsletter unsubscribes,
suppressions and removals, withdrawn WhatsApp marketing consents, and processing restrictions
requested or applied after the backup (#2437, ADR-0210). A repeated restriction
covers all processing; lift it and record a new one where less is wanted. Migrations `sql/1580` and `sql/1581` record them in the
ledger; apply them before the next `export-erasures.sh` and before
`erasures:replay`. E-mail and WhatsApp suppression lists and Telegram opt-outs
are still reviewed by hand.
