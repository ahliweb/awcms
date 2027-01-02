---
"awcms": minor
---

After a restore, `erasures:replay` now also repeats Telegram opt-outs of customer
contacts (per purpose) and ended staff chat bindings made after the backup
(#2437, ADR-0210 section 8). It only stops: nothing is opted in or linked again.
Migrations `sql/1900` and `sql/1901` record them in the ledger by record id, with
no chat id or hash; apply them before the next `export-erasures.sh` and before
`erasures:replay`.
